'use strict';

// Korean, Revised Romanization of Korean, as pronounced: sound changes across
// syllables are applied (같이 gachi, 합니다 hamnida, 신라 silla) because the
// point is singing along. Hangul is algorithmic, so no dictionary is needed.
// Out of scope: ㄴ insertion (꽃잎) and tensing, which RR doesn't mark anyway.

const HANGUL_FIRST = 0xac00;
const HANGUL_LAST = 0xd7a3;

const INITIALS = ['ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const VOWELS = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const VOWEL_I = 20;
const FINALS = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];

const ONSET = {
  'ㄱ': 'g', 'ㄲ': 'kk', 'ㄴ': 'n', 'ㄷ': 'd', 'ㄸ': 'tt', 'ㄹ': 'r', 'ㅁ': 'm', 'ㅂ': 'b', 'ㅃ': 'pp', 'ㅅ': 's',
  'ㅆ': 'ss', 'ㅇ': '', 'ㅈ': 'j', 'ㅉ': 'jj', 'ㅊ': 'ch', 'ㅋ': 'k', 'ㅌ': 't', 'ㅍ': 'p', 'ㅎ': 'h',
};

// How a final consonant sounds at the end of a word or before a consonant.
const CODA = {
  '': '', 'ㄱ': 'k', 'ㄲ': 'k', 'ㄳ': 'k', 'ㄴ': 'n', 'ㄵ': 'n', 'ㄶ': 'n', 'ㄷ': 't', 'ㄹ': 'l', 'ㄺ': 'k',
  'ㄻ': 'm', 'ㄼ': 'l', 'ㄽ': 'l', 'ㄾ': 'l', 'ㄿ': 'p', 'ㅀ': 'l', 'ㅁ': 'm', 'ㅂ': 'p', 'ㅄ': 'p', 'ㅅ': 't',
  'ㅆ': 't', 'ㅇ': 'ng', 'ㅈ': 't', 'ㅊ': 't', 'ㅋ': 'k', 'ㅌ': 't', 'ㅍ': 'p', 'ㅎ': 't',
};

// Before a vowel, a double final keeps its first consonant and carries the
// second into the next syllable (읽어 il-geo). ㄶ and ㅀ drop the ㅎ and carry
// the first one (많이 ma-ni, 싫어 si-reo).
const LIAISON_SPLIT = {
  'ㄳ': ['ㄱ', 'ㅅ'], 'ㄵ': ['ㄴ', 'ㅈ'], 'ㄶ': ['', 'ㄴ'], 'ㄺ': ['ㄹ', 'ㄱ'], 'ㄻ': ['ㄹ', 'ㅁ'], 'ㄼ': ['ㄹ', 'ㅂ'],
  'ㄽ': ['ㄹ', 'ㅅ'], 'ㄾ': ['ㄹ', 'ㅌ'], 'ㄿ': ['ㄹ', 'ㅍ'], 'ㅀ': ['', 'ㄹ'], 'ㅄ': ['ㅂ', 'ㅅ'],
};

const NASAL = { k: 'ng', t: 'n', p: 'm' };
const isStop = coda => coda === 'k' || coda === 't' || coda === 'p';
const ASPIRATED = { 'ㄱ': 'k', 'ㄷ': 't', 'ㅈ': 'ch' };

const decompose = code => {
  const n = code - HANGUL_FIRST;
  return { initial: INITIALS[Math.floor(n / 588)], vowel: Math.floor((n % 588) / 28), final: FINALS[n % 28] };
};

// Romanizes the boundary between a syllable ending in `final` and the next
// one starting with `initial`: returns [coda of the first, onset of the next].
function romanizeBoundary(final, initial, nextVowel) {
  if (!final) return ['', ONSET[initial]];
  const coda = CODA[final];

  if (initial === 'ㅇ') {
    if (final === 'ㅇ') return ['ng', ''];
    if (final === 'ㅎ') return ['', ''];
    const [stay, move] = LIAISON_SPLIT[final] ?? ['', final];
    // Palatalization: 같이 gachi, 굳이 guji.
    if (nextVowel === VOWEL_I && move === 'ㄷ') return [CODA[stay], 'j'];
    if (nextVowel === VOWEL_I && move === 'ㅌ') return [CODA[stay], 'ch'];
    return [CODA[stay], ONSET[move]];
  }

  if (final === 'ㅎ' || final === 'ㄶ' || final === 'ㅀ') {
    const kept = final === 'ㄶ' ? 'n' : final === 'ㅀ' ? 'l' : '';
    if (ASPIRATED[initial]) return [kept, ASPIRATED[initial]];
    if (initial === 'ㅅ') return [kept, 'ss'];
    if (initial === 'ㄴ') return final === 'ㅀ' ? ['l', 'l'] : ['n', 'n'];
  }

  if (initial === 'ㅎ') {
    if (!isStop(coda)) return [coda, 'h'];
    const kept = LIAISON_SPLIT[final]?.[0] === 'ㄹ' ? 'l' : '';
    if (final === 'ㅈ' || final === 'ㅊ') return [kept, 'ch'];
    return [kept, coda];
  }

  if (initial === 'ㄹ') {
    if (coda === 'l' || coda === 'n') return ['l', 'l'];
    if (coda === 'm' || coda === 'ng') return [coda, 'n'];
    if (isStop(coda)) return [NASAL[coda], 'n'];
  }

  if (initial === 'ㄴ' && coda === 'l') return ['l', 'l'];
  if ((initial === 'ㄴ' || initial === 'ㅁ') && isStop(coda)) return [NASAL[coda], ONSET[initial]];
  return [coda, ONSET[initial]];
}

// One romanized piece per code point of `text`, so callers can regroup the
// output by their own spans (KRC words) after sound changes are applied.
function koreanPieces(text) {
  const chars = [...text];
  const syllables = chars.map(ch => {
    const code = ch.codePointAt(0);
    return code >= HANGUL_FIRST && code <= HANGUL_LAST ? decompose(code) : null;
  });

  return chars.map((ch, i) => {
    const syllable = syllables[i];
    if (!syllable) return ch;
    const prev = syllables[i - 1];
    const next = syllables[i + 1];
    const onset = prev ? romanizeBoundary(prev.final, syllable.initial, syllable.vowel)[1] : ONSET[syllable.initial];
    const coda = next ? romanizeBoundary(syllable.final, next.initial, next.vowel)[0] : CODA[syllable.final];
    return onset + VOWELS[syllable.vowel] + coda;
  });
}

const romanizeKorean = text => koreanPieces(text).join('');

const HANGUL_RE = /[가-힣]/;
const KANA_RE = /[぀-ヿ]/;
const HAN_RE = /\p{Script=Han}/u;

// Which romanizer a line of lyrics needs, if any.
function scriptOf(text) {
  if (HANGUL_RE.test(text)) return 'ko';
  if (KANA_RE.test(text)) return 'ja';
  if (HAN_RE.test(text)) return 'zh';
  return null;
}

// Chinese, Hanyu Pinyin with tone marks, one syllable per character. Needs
// the dictionary the extension downloads on demand (scripts/build-pinyin.py).
// Longest phrase match first, so multi-reading characters take the reading
// their word needs (长大 zhǎng dà, 长久 cháng jiǔ).
const MAX_PINYIN_PHRASE = 4;

function pinyinPieces(text, dictionary) {
  const chars = [...text];
  const pieces = [];
  for (let i = 0; i < chars.length;) {
    let phraseLength = 0;
    for (let length = Math.min(MAX_PINYIN_PHRASE, chars.length - i); length >= 2; length--) {
      const reading = dictionary.phrases[chars.slice(i, i + length).join('')];
      if (reading) {
        reading.split(' ').forEach(syllable => pieces.push(`${syllable} `));
        phraseLength = length;
        break;
      }
    }
    if (phraseLength) {
      i += phraseLength;
      continue;
    }
    const reading = dictionary.chars[chars[i]];
    pieces.push(reading ? `${reading} ` : chars[i]);
    i++;
  }
  return pieces;
}
