const KUGOU_SEARCH = 'https://mobileservice.kugou.com/api/v3/search/song';
const KUGOU_LYRIC_SEARCH = 'https://lyrics.kugou.com/search';
const KUGOU_LYRIC_DOWNLOAD = 'https://lyrics.kugou.com/download';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': 'https://music.youtube.com',
  'Access-Control-Allow-Methods': 'GET',
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const title = url.searchParams.get('title') || '';
    const artist = url.searchParams.get('artist') || '';
    const duration = Number(url.searchParams.get('duration')) || null;

    if (url.pathname === '/lyrics') {
      if (!title) return json({ synced: null }, 400);
      try {
        const candidate = await findCandidate(title, artist, duration);
        const synced = candidate ? await downloadLrc(candidate) : null;
        return json({ synced });
      } catch (e) {
        return json({ synced: null, error: String(e) });
      }
    }

    if (url.pathname === '/words') {
      if (!title) return json({ lines: null }, 400);
      try {
        const candidate = await findCandidate(title, artist, duration);
        const lines = candidate ? await downloadKrc(candidate) : null;
        return json({ lines });
      } catch (e) {
        return json({ lines: null, error: String(e) });
      }
    }

    return json({ error: 'not found' }, 404);
  },
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

async function findCandidate(title, artist, duration) {
  // KuGou often knows a song only by one of the titles YTM combines:
  // "Don't Like Her (그 애 참 싫다)" and "点線 - Dotted Line" match nothing
  // but the artist, while "그 애 참 싫다" and "点線" find them.
  const keywords = [title, ...alternateTitles(title)].map(t => `${t} ${artist}`.trim());
  for (const keyword of keywords) {
    const sq = new URLSearchParams({ format: 'json', keyword, page: '1', pagesize: '10', showtype: '1' });
    const sr = await fetch(`${KUGOU_SEARCH}?${sq}`);
    if (!sr.ok) continue;
    const entry = pickCandidate((await sr.json())?.data?.info || [], duration, title, artist);
    if (!entry) continue;

    const lq = new URLSearchParams({ ver: '1', man: 'yes', client: 'pc', keyword, hash: entry.hash });
    const lr = await fetch(`${KUGOU_LYRIC_SEARCH}?${lq}`);
    if (!lr.ok) return null;
    return (await lr.json())?.candidates?.[0] || null;
  }
  return null;
}

const FEATURE_RE = /^(?:feat|ft|with|prod)\b/i;
const NOT_A_TITLE_RE = /\b(?:remaster(?:ed)?|edit|from|op|ed|ost|theme)\b/i;
const MAX_ALTERNATE_TITLES = 2;

// Alternate titles inside brackets or on either side of a spaced dash,
// skipping featured artists and version or edition notes.
function alternateTitles(title) {
  const bracketed = title.match(/[(（[]([^)）\]]+)[)）\]]/)?.[1];
  const dashParts = title.replace(/[(（[][^)）\]]*[)）\]]/g, '').split(/\s+[-\u2013\u2014]\s+/);
  const candidates = [bracketed, ...(dashParts.length > 1 ? dashParts : [])]
    .map(t => t?.trim())
    .filter(t => t && t !== title && !FEATURE_RE.test(t) && !VERSION_MARKER_RE.test(t) && !NOT_A_TITLE_RE.test(t));
  return [...new Set(candidates)].slice(0, MAX_ALTERNATE_TITLES);
}

// KuGou's results are relevance-ranked but include alternate versions with
// the same title (Demo/Live/DJ, "Japanese Ver."), and those can match the
// track's length exactly: picking purely by closest duration chose
// "STAY (Japanese Ver.)" at 231s over the original at 230s. A search that
// misses the title still returns the artist's other hits ("Blueming" for
// "Don't Like Her"), so a candidate must share a word with the title. Within
// that, keep KuGou's order and relax length, then version, one at a time.
// Length never relaxes past LOOSE: lyric videos and remasters run a few
// seconds off, while a different cut or cover is usually much further out.
const DURATION_TOLERANCE_S = 3;
const LOOSE_DURATION_TOLERANCE_S = 15;
const VERSION_MARKER_RE = /\b(?:ver|version|inst|instrumental|live|remix|sped|slowed|acoustic|dj|demo|karaoke)\b|伴奏|现场|版/i;

const titleWords = s => new Set(s.toLowerCase().replace(/’/g, "'").split(/[^\p{L}\p{N}']+/u).filter(Boolean));

function pickCandidate(info, duration, title, artist) {
  const shares = (text, words) => [...titleWords(text || '')].some(w => words.has(w));
  const wantedTitle = titleWords(title), wantedArtist = titleWords(artist);
  const sharesTitle = entry => shares(entry.songname, wantedTitle);
  // Same-title songs by other artists exist; the artist is only a preference
  // because KuGou may name it in another script (BOL4 / 脸红的思春期).
  const sharesArtist = entry => shares(entry.singername, wantedArtist);
  const lengthWithin = tolerance => entry => !duration || typeof entry.duration !== 'number' ||
    Math.abs(entry.duration - duration) <= tolerance;
  const fitsLength = lengthWithin(DURATION_TOLERANCE_S);
  const roughlyFitsLength = lengthWithin(LOOSE_DURATION_TOLERANCE_S);
  const titleHasMarker = VERSION_MARKER_RE.test(title);
  const isPlainVersion = entry => titleHasMarker || !VERSION_MARKER_RE.test(entry.songname || '');

  const titled = info.filter(sharesTitle);
  const named = [...titled.filter(sharesArtist), ...titled.filter(e => !sharesArtist(e))];
  return named.find(e => fitsLength(e) && isPlainVersion(e))
    || named.find(fitsLength)
    || named.find(e => roughlyFitsLength(e) && isPlainVersion(e))
    || null;
}

// KuGou returns a single placeholder line ("纯音乐，请欣赏", "instrumental
// music, please enjoy") instead of a proper 404 when it has no real lyrics
// for a track. Left as-is, that's still a non-null result, so it would
// "win" content.js's source race and block LRCLib from getting a fair shot
// at the same track. Treat it (or any suspiciously line-sparse result) as
// no match instead.
const NO_LYRICS_RE = /纯音乐[，,]?\s*请欣赏/;
function isRealLyrics(text) {
  const timedLines = text.split('\n').filter(l => /\[\d{2}:\d{2}[.,]\d{2,3}\]/.test(l) && !NO_LYRICS_RE.test(l));
  return timedLines.length >= 3;
}

async function downloadLrc(candidate) {
  const dq = new URLSearchParams({
    ver: '1', client: 'pc', id: candidate.id, accesskey: candidate.accesskey, fmt: 'lrc', charset: 'utf8',
  });
  const dr = await fetch(`${KUGOU_LYRIC_DOWNLOAD}?${dq}`);
  if (!dr.ok) return null;
  const content = (await dr.json())?.content;
  if (!content) return null;
  const text = decodeBase64Utf8(content);
  return isRealLyrics(text) ? text : null;
}

async function downloadKrc(candidate) {
  const dq = new URLSearchParams({
    ver: '1', client: 'pc', id: candidate.id, accesskey: candidate.accesskey, fmt: 'krc',
  });
  const dr = await fetch(`${KUGOU_LYRIC_DOWNLOAD}?${dq}`);
  if (!dr.ok) return null;
  const content = (await dr.json())?.content;
  if (!content) return null;
  const text = await decryptKrc(content);
  return text ? parseKrc(text) : null;
}

// atob() alone treats each decoded byte as a Latin-1 code unit, which
// mangles any multi-byte UTF-8 text (Hangul, full-width punctuation, etc).
function decodeBase64Utf8(b64) {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

// KuGou's word-timed format: 4-byte "krc1" header, then the rest XORed with
// a fixed repeating 16-byte key, then zlib-deflated. Algorithm per
// ddddxxx/LyricsKit (MPL-2.0): https://github.com/ddddxxx/LyricsKit
const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

async function decryptKrc(b64) {
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  if (new TextDecoder('ascii').decode(raw.slice(0, 4)) !== 'krc1') return null;

  const body = raw.slice(4);
  const decrypted = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) decrypted[i] = body[i] ^ KRC_KEY[i & 0b1111];

  const inflated = await inflateDeflate(decrypted);
  return new TextDecoder('utf-8').decode(inflated);
}

async function inflateDeflate(bytes) {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const chunks = [];
  const reader = ds.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

// Line headers look like "[offsetMs,durationMs]"; each word inside a line
// is tagged "<offsetMs,durationMs,flag>text", offset relative to the line.
// KRC carries a [language:] block (base64 JSON). Its type 0 entry romanizes
// every timed line word by word, aligned with the KRC tokens. Japanese gets
// real romaji; Korean gets Chinese phonetic characters, useless outside
// China, so a block that isn't almost all Latin letters is ignored.
const ROMANIZATION_TYPE = 0;
const MIN_LATIN_SHARE = 0.9;

function krcRomanization(text) {
  const block = text.match(/^\[language:([^\]]*)\]/m)?.[1];
  if (!block) return null;
  try {
    const content = JSON.parse(decodeBase64Utf8(block)).content || [];
    const lines = content.find(c => c.type === ROMANIZATION_TYPE)?.lyricContent;
    if (!Array.isArray(lines)) return null;
    const letters = lines.flat().join('').replace(/[^\p{L}]/gu, '');
    const latin = letters.replace(/[^\p{Script=Latin}]/gu, '');
    return letters && latin.length / letters.length >= MIN_LATIN_SHARE ? lines : null;
  } catch {
    return null;
  }
}

function parseKrc(text) {
  const lineRe = /^\[(\d+),(\d+)\]/;
  const wordRe = /<(\d+),(\d+),\d+>([^<[]*)/g;
  const romanization = krcRomanization(text);
  const lines = [];
  let timedIndex = -1;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = lineRe.exec(line);
    if (!m) continue;
    timedIndex++;
    const romaji = romanization?.[timedIndex] || [];
    const words = [];
    wordRe.lastIndex = 0;
    let wm;
    for (let tokenIndex = 0, rest = line.slice(m[0].length); (wm = wordRe.exec(rest)) !== null; tokenIndex++) {
      if (!wm[3]) continue;
      const word = { offset: +wm[1] / 1000, duration: +wm[2] / 1000, text: wm[3] };
      if (romaji[tokenIndex]) word.romaji = romaji[tokenIndex];
      words.push(word);
    }
    if (words.length) lines.push({ time: +m[1] / 1000, duration: +m[2] / 1000, words });
  }
  // Same reasoning as isRealLyrics() above: a near-empty result is more
  // likely a placeholder/instrumental match than a real song.
  return lines.length >= 3 ? lines : null;
}
