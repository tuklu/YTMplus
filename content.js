'use strict';

const SEL = {
  title:    '.title.style-scope.ytmusic-player-bar',
  byline:   '.byline.style-scope.ytmusic-player-bar',
  shelf:    'ytmusic-description-shelf-renderer',
  video:    'video',
  tabs:     'tp-yt-paper-tab',
  tabContents: 'ytmusic-section-list-renderer #contents',
};

const CONTAINER_ID = 'ytsl-container';
const STORAGE_KEY  = 'ytsl-v1';
const SOURCE_TIMEOUT_MS = 10000;

const DEFAULTS = { sync: true, followAlong: false };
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
// own timeout, not a song-change abort) — these sources can be transiently flaky.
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

async function fetchLRCLib(title, artist, signal) {
  return withRetry(async () => {
    const q = new URLSearchParams({ track_name: title, artist_name: artist });
    const r = await fetch(`https://lrclib.net/api/get?${q}`, { signal: withTimeout(signal) });
    if (!r.ok) return { synced: null, plain: null };
    const d = await r.json();
    return { synced: d.syncedLyrics || null, plain: d.plainLyrics || null };
  });
}

const PROXY_BASE = 'https://ytm-lyrics-proxy.jisnukalita.workers.dev';

// KuGou's API blocks requests made directly from a browser tab (TLS/header
// fingerprinting), so this goes through our own Cloudflare Worker, which
// makes the same lookup server-side where that fingerprinting doesn't apply.
async function fetchKuGou(title, artist, signal) {
  return withRetry(async () => {
    const q = new URLSearchParams({ title, artist });
    const r = await fetch(`${PROXY_BASE}/lyrics?${q}`, { signal: withTimeout(signal) });
    if (!r.ok) return { synced: null, plain: null };
    const d = await r.json();
    return { synced: d.synced || null, plain: null };
  });
}

// Word-level ("follow along") timing only exists via KuGou's KRC format,
// so this is fetched separately and only when that mode is actually on.
async function fetchWords(title, artist, signal) {
  try {
    const q = new URLSearchParams({ title, artist });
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
async function raceSources(title, artist, signal) {
  const raceCtrl = new AbortController();
  const linked = AbortSignal.any([signal, raceCtrl.signal]);
  const sources = [['lrclib', fetchLRCLib], ['kugou', fetchKuGou]];
  const start = performance.now();

  return new Promise(resolve => {
    let bestPlain = null;
    let remaining = sources.length;
    let settled = false;

    sources.forEach(([name, source]) => {
      source(title, artist, linked)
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
            resolve(result);
            return;
          }
          if (!bestPlain && result.plain) bestPlain = result.plain;
          if (remaining === 0) {
            settled = true;
            resolve({ synced: null, plain: bestPlain });
          }
        });
    });
  });
}

// Some sources (KuGou in particular) stitch production credits into the LRC
// as regular timed lines rather than metadata tags — filter those out too.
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

function parseLRC(lrc) {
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
    const text = decodeHtmlEntities(line.replace(/\[[\d:.,]+\]/g, '').trim());
    if (CREDIT_LINE_RE.test(text)) continue;
    for (const t of times) out.push({ time: t, text });
  }
  return out.sort((a, b) => a.time - b.time);
}

// A source's credit metadata for the artist doesn't always match YTM's
// byline exactly (e.g. "Sasha Sloan" vs "Sasha Alex Sloan"), so this checks
// word overlap rather than requiring an exact string match.
function wordOverlapMatch(a, b) {
  const words = s => new Set(s.toLowerCase().split(/\s+/).filter(Boolean));
  const wa = words(a), wb = words(b);
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (!small.size) return false;
  let hits = 0;
  for (const w of small) if (big.has(w)) hits++;
  return hits / small.size >= 0.5;
}

function isSelfReferenceLine(text, title, artist) {
  const parts = text.trim().split(/\s*[-–—]\s*/);
  if (parts.length !== 2) return false;
  const [a, b] = parts;
  return (wordOverlapMatch(a, title) && wordOverlapMatch(b, artist)) ||
         (wordOverlapMatch(a, artist) && wordOverlapMatch(b, title));
}

// YTM's own Lyrics shelf (LyricFind, plain text, no credits/self-declared
// names) is a clean reference — reading it lets us drop synced-source lines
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

function entryText(entry) {
  return entry.text ?? entry.words.map(w => w.text).join(' ');
}

function filterAgainstReference(entries, referenceLines) {
  return entries.filter(entry => {
    const text = entryText(entry).trim();
    if (!text) return true;
    return referenceLines.some(ref => wordOverlapMatch(text, ref));
  });
}

const sync = {
  title: '', artist: '',
  lines: [], hasSynced: false, plain: '',
  words: null, wordsFor: '',
  currentIdx: -1, injectedFor: '', injectedMode: '', refFilteredFor: '',
  fetchCtrl: null, pending: false,
};

function ensureWordsLoaded() {
  if (!modes.followAlong || !sync.title || sync.wordsFor === sync.title) return;
  const title = sync.title, artist = sync.artist;
  sync.wordsFor = title;
  fetchWords(title, artist, sync.fetchCtrl?.signal ?? new AbortController().signal).then(words => {
    if (sync.title !== title) return;
    sync.words = words;
    renderCurrentState();
  });
}

// When follow-along is on and word-level data exists for this song, that
// becomes the source of truth for rendering instead of the line-only sync.
function activeLineSource() {
  return (modes.followAlong && sync.words && sync.words.length) ? sync.words : sync.lines;
}

const getTitle  = () => document.querySelector(SEL.title)?.textContent?.trim() ?? '';
const getArtist = () => (document.querySelector(SEL.byline)?.textContent?.trim() ?? '').split('•')[0].trim();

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
  sync.currentIdx   = -1;
}

// YTM is an SPA that doesn't always fully tear down the watch page's DOM
// when navigating elsewhere (e.g. to an artist page while a song keeps
// playing in the mini-player), so "Lyrics tab selected" state can go stale
// and still read as active. The URL is a reliable signal that doesn't.
const isOnWatchPage = () => location.pathname === '/watch';

function isLyricsTabActive() {
  const tabs = [...document.querySelectorAll(SEL.tabs)];
  const lyricsTab = tabs.find(t => t.textContent.trim() === 'Lyrics');
  if (!lyricsTab) return false;
  // YTM marks the active tab with both a class and an aria attribute
  return lyricsTab.classList.contains('iron-selected') ||
         lyricsTab.getAttribute('aria-selected') === 'true';
}

// ytmusic-description-shelf-renderer isn't unique to the Lyrics tab — YTM
// reuses it for e.g. an artist page's "About" shelf. During SPA navigation
// location.pathname can lag the DOM swap, so isOnWatchPage() alone isn't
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
// with nothing usable — otherwise leave YTM's own shelf/spinner showing.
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

function inject() {
  if (!modes.sync) return;
  if (!isOnWatchPage()) return;
  if (!lyricsTabExists()) return;
  const shelf = document.querySelector(SEL.shelf);
  if (!shelf && !isLyricsTabActive()) return;

  let justFiltered = false;
  if (sync.refFilteredFor !== sync.title) {
    const refLines = getReferenceLines(shelf);
    if (refLines && refLines.length >= 2) {
      sync.lines = filterAgainstReference(sync.lines, refLines);
      if (sync.words) sync.words = filterAgainstReference(sync.words, refLines);
      sync.refFilteredFor = sync.title;
      justFiltered = true;
    }
  }

  const hasLines = sync.hasSynced && sync.lines.length;
  const source = hasLines ? activeLineSource() : null;
  const mode = source === sync.words ? 'words' : 'lines';
  if (!justFiltered && sync.injectedFor === sync.title && sync.injectedMode === mode && document.getElementById(CONTAINER_ID)) return;

  removeInjected();

  const wrap = document.createElement('div');
  wrap.id = CONTAINER_ID;

  if (hasLines) {
    source.forEach((line, i) => {
      const d = document.createElement('div');
      d.className = 'ytsl-line ytsl-future';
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
      d.addEventListener('click', () => {
        const v = document.querySelector(SEL.video);
        if (v) v.currentTime = line.time;
      });
      wrap.appendChild(d);
    });
  } else if (sync.plain) {
    const note = document.createElement('div');
    note.className   = 'ytsl-status';
    note.textContent = 'No timestamped lyrics — showing static';
    wrap.appendChild(note);
    sync.plain.split('\n').forEach(line => {
      const d = document.createElement('div');
      d.className   = 'ytsl-line ytsl-future';
      d.textContent = line;
      wrap.appendChild(d);
    });
  } else {
    const d = document.createElement('div');
    d.className   = 'ytsl-status';
    d.textContent = 'No lyrics found for this track.';
    wrap.appendChild(d);
  }

  if (!_mountWrap(wrap)) return;
  sync.injectedFor  = sync.title;
  sync.injectedMode = mode;
  sync.currentIdx   = -1;
  startHighlight();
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

  const video = document.querySelector(SEL.video);
  if (!video) { rafId = requestAnimationFrame(tick); return; }

  const source = activeLineSource();
  const t = video.currentTime;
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
    if (idx >= 0 && els[idx]) els[idx].scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  if (sync.injectedMode === 'words' && idx >= 0) {
    const words = wrap.children[idx]?.querySelectorAll('.ytsl-word');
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
  sync.lines = []; sync.plain = ''; sync.hasSynced = false;
  sync.words = null;
  sync.refFilteredFor = '';
  sync.pending = true;
  removeInjected();

  ensureWordsLoaded();

  try {
    const { synced, plain } = await raceSources(title, artist, sync.fetchCtrl.signal);
    if (synced) {
      sync.lines = parseLRC(synced);
      if (sync.lines[0] && isSelfReferenceLine(sync.lines[0].text, title, artist)) sync.lines.shift();
      sync.hasSynced = sync.lines.length > 0;
    }
    sync.plain = plain ? decodeHtmlEntities(plain) : '';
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
    // The song can keep playing in the mini-player after navigating away
    // from the watch page — clean up anything left mounted on the wrong page.
    if (sync.injectedFor && !isOnWatchPage()) {
      removeInjected();
      return;
    }
    if (!modes.sync || !sync.title) return;
    if (sync.injectedFor === sync.title) return;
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
    onSongChange();
    return true;
  };

  if (!tryTitle()) {
    const obs = new MutationObserver(() => { if (tryTitle()) obs.disconnect(); });
    obs.observe(document.body, { childList: true, subtree: true });
  }
}

chrome.storage.local.get(STORAGE_KEY).then(result => {
  modes = { ...DEFAULTS, ...(result[STORAGE_KEY] || {}) };
  applyModes();
  boot();
});
