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

    if (url.pathname === '/lyrics') {
      if (!title) return json({ synced: null }, 400);
      try {
        const candidate = await findCandidate(title, artist);
        const synced = candidate ? await downloadLrc(candidate) : null;
        return json({ synced });
      } catch (e) {
        return json({ synced: null, error: String(e) });
      }
    }

    if (url.pathname === '/words') {
      if (!title) return json({ lines: null }, 400);
      try {
        const candidate = await findCandidate(title, artist);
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

async function findCandidate(title, artist) {
  const keyword = `${title} ${artist}`.trim();

  const sq = new URLSearchParams({ format: 'json', keyword, page: '1', pagesize: '1', showtype: '1' });
  const sr = await fetch(`${KUGOU_SEARCH}?${sq}`);
  if (!sr.ok) return null;
  const hash = (await sr.json())?.data?.info?.[0]?.hash;
  if (!hash) return null;

  const lq = new URLSearchParams({ ver: '1', man: 'yes', client: 'pc', keyword, hash });
  const lr = await fetch(`${KUGOU_LYRIC_SEARCH}?${lq}`);
  if (!lr.ok) return null;
  return (await lr.json())?.candidates?.[0] || null;
}

async function downloadLrc(candidate) {
  const dq = new URLSearchParams({
    ver: '1', client: 'pc', id: candidate.id, accesskey: candidate.accesskey, fmt: 'lrc', charset: 'utf8',
  });
  const dr = await fetch(`${KUGOU_LYRIC_DOWNLOAD}?${dq}`);
  if (!dr.ok) return null;
  const content = (await dr.json())?.content;
  return content ? decodeBase64Utf8(content) : null;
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
// ddddxxx/LyricsKit (MPL-2.0) — https://github.com/ddddxxx/LyricsKit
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
function parseKrc(text) {
  const lineRe = /^\[(\d+),(\d+)\]/;
  const wordRe = /<(\d+),(\d+),\d+>([^<[]*)/g;
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = lineRe.exec(line);
    if (!m) continue;
    const words = [];
    wordRe.lastIndex = 0;
    let wm;
    for (const rest = line.slice(m[0].length); (wm = wordRe.exec(rest)) !== null;) {
      if (wm[3]) words.push({ offset: +wm[1] / 1000, duration: +wm[2] / 1000, text: wm[3] });
    }
    if (words.length) lines.push({ time: +m[1] / 1000, duration: +m[2] / 1000, words });
  }
  return lines.length ? lines : null;
}
