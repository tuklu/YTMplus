#!/usr/bin/env python3
"""Builds the pinyin dictionary the extension downloads on demand.

Characters take their most common Mandarin reading from Unicode's Unihan
database (kMandarin). Phrases come from CC-CEDICT, kept only where a
character reads differently than on its own (长大 zhǎng dà vs 长 cháng), which
is what greedy longest-match lookup needs.

Output: worker/assets/pinyin-v1.json, {"chars": {...}, "phrases": {...}}.
Data licenses: Unihan, Unicode License v3; CC-CEDICT, CC BY-SA 4.0. The
output file is a derivative of CC-CEDICT and carries the same license.

Usage: scripts/build-pinyin.py [--unihan Unihan.zip] [output path]
If unicode.org is unreachable, pass a local Unihan.zip; Arch ships one in the
unicode-character-database package (/usr/share/unicode/Unihan.zip).
"""
import argparse
import gzip
import io
import json
import re
import sys
import tempfile
import unicodedata
import urllib.request
import zipfile
from pathlib import Path

UNIHAN_URL = "https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip"
CEDICT_URL = "https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz"
DEFAULT_OUTPUT = Path(__file__).resolve().parent.parent / "worker" / "assets" / "pinyin-v1.json"

NOTICE = (
    "Character readings: Unicode Unihan database, Copyright Unicode, Inc., "
    "Unicode License v3 (https://www.unicode.org/license.txt). "
    "Phrase readings: CC-CEDICT (https://cc-cedict.org), CC BY-SA 4.0 "
    "(https://creativecommons.org/licenses/by-sa/4.0/). This file is derived "
    "from CC-CEDICT and is distributed under CC BY-SA 4.0."
)
MAX_PHRASE_LENGTH = 4
TONE_MARKS = {
    "a": "āáǎà", "e": "ēéěè", "i": "īíǐì", "o": "ōóǒò", "u": "ūúǔù", "ü": "ǖǘǚǜ",
}
CEDICT_LINE = re.compile(r"^(\S+) (\S+) \[([^\]]+)\]")


def is_han(text: str) -> bool:
    return all("CJK UNIFIED IDEOGRAPH" in unicodedata.name(ch, "") for ch in text)


def numbered_to_marked(syllable: str) -> str:
    """cedict "zhang3" / "lu:4" to "zhǎng" / "lǜ"."""
    syllable = syllable.lower().replace("u:", "ü").replace("v", "ü")
    if not syllable[-1].isdigit():
        return syllable
    tone, body = int(syllable[-1]), syllable[:-1]
    if tone not in (1, 2, 3, 4):
        return body
    # Standard placement: a or e if present, the o of "ou", else the last vowel.
    for vowel in ("a", "e"):
        if vowel in body:
            return body.replace(vowel, TONE_MARKS[vowel][tone - 1], 1)
    if "ou" in body:
        return body.replace("o", TONE_MARKS["o"][tone - 1], 1)
    for i in range(len(body) - 1, -1, -1):
        if body[i] in TONE_MARKS:
            return body[:i] + TONE_MARKS[body[i]][tone - 1] + body[i + 1:]
    return body


def fetch(url: str, workdir: Path) -> bytes:
    path = workdir / url.rsplit("/", 1)[1]
    if not path.exists():
        print(f"downloading {url}", file=sys.stderr)
        urllib.request.urlretrieve(url, path)
    return path.read_bytes()


def unihan_readings(raw_zip: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(raw_zip)) as archive:
        text = archive.read("Unihan_Readings.txt").decode("utf-8")
    chars = {}
    for line in text.splitlines():
        if "\tkMandarin\t" not in line:
            continue
        code, _, readings = line.split("\t")
        char = chr(int(code[2:], 16))
        if char <= "￿":
            chars[char] = readings.split()[0]
    return chars


def cedict_phrases(raw_gz: bytes, chars: dict) -> dict:
    phrases = {}
    for line in gzip.decompress(raw_gz).decode("utf-8").splitlines():
        match = CEDICT_LINE.match(line)
        if not match:
            continue
        traditional, simplified, pinyin = match.groups()
        syllables = [numbered_to_marked(s) for s in pinyin.split()]
        for word in {traditional, simplified}:
            if not 2 <= len(word) <= MAX_PHRASE_LENGTH or len(syllables) != len(word) or not is_han(word):
                continue
            if word in phrases:
                continue
            default = [chars.get(ch, "") for ch in word]
            if syllables != default:
                phrases[word] = " ".join(syllables)
    return phrases


def main() -> None:
    parser = argparse.ArgumentParser(description="Build the pinyin dictionary.")
    parser.add_argument("output", nargs="?", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--unihan", type=Path, help="local Unihan.zip instead of downloading it")
    args = parser.parse_args()
    output = args.output
    with tempfile.TemporaryDirectory() as tmp:
        workdir = Path(tmp)
        unihan_zip = args.unihan.read_bytes() if args.unihan else fetch(UNIHAN_URL, workdir)
        chars = unihan_readings(unihan_zip)
        phrases = cedict_phrases(fetch(CEDICT_URL, workdir), chars)
    output.parent.mkdir(parents=True, exist_ok=True)
    dictionary = {"notice": NOTICE, "chars": chars, "phrases": phrases}
    output.write_text(json.dumps(dictionary, ensure_ascii=False, separators=(",", ":")))
    print(f"{output}: {len(chars)} characters, {len(phrases)} phrases, {output.stat().st_size // 1024} KiB", file=sys.stderr)


if __name__ == "__main__":
    main()
