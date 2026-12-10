# How YTM+ works

A Manifest V3 extension with no build step and no dependencies. Plain JS files,
loaded as-is.

| File | Runs in | Job |
|---|---|---|
| `content.js` | music.youtube.com, isolated world | everything: song detection, lookup, parsing, verification, rendering, highlighting |
| `romanize.js` | music.youtube.com, isolated world | Korean romanization, script detection, pinyin lookup |
| `hanzi-fold.js` | music.youtube.com, isolated world | traditional to simplified Chinese folding for verification (generated) |
| `lyrics-cache.js` | music.youtube.com, isolated world | 30-day lyrics cache in `chrome.storage.local` |
| `page-bridge.js` | music.youtube.com, page world (`"world": "MAIN"`) | relays YTM's player API (time, duration, seek) |
| `styles.css` | music.youtube.com | lyrics styling |
| `popup.*` | extension popup | the two toggles, saved to `chrome.storage.local` |
| `worker/worker.js` | Cloudflare Worker | KuGou lookups (KuGou blocks browser requests) |
| `worker/assets/` | Cloudflare static assets | the pinyin dictionary (generated) |

## The flow, one song

1. **Detect the song.** `onSongChange()` fires from three places, because YTM
   doesn't change the DOM the same way every time: an observer on the player
   bar title, a body-wide observer, and a 1s poll. It no-ops if title and
   artist haven't changed.
2. **Build the search.** `lookupQuery()` turns the player bar into
   `{title, artist}`. Songs are used as-is (minus junk brackets like
   "(Official Video)"). Uploaded videos are detected by "N views" in the byline:
   the byline is then the uploader's channel, so artist and title are split out
   of "A - B" in the title.
3. **Fetch.** The lyrics cache is checked first (`readCachedLyrics()`). On a
   miss, `raceSources()` queries LRCLib and the worker in parallel. The first
   synced result wins and the other is cancelled. If nothing is synced, the
   first plain text is kept as a fallback. The result is cached; failed
   lookups are not, since they can be transient.

   The cache keeps one entry per song (lyrics, source, word timing) plus an
   index of last-played times. A play resets the song's clock, songs unplayed
   for 30 days are swept on page load, and entries from another extension
   version are ignored, so every release starts fresh. The wrong-song check
   evicts what it rejects and caches what it recovers. The extension asks for
   `unlimitedStorage` because word timing is 20 to 50 KB per song.
4. **Parse.** `parseLRC()` plus `stripCreditRuns()`: drops metadata tags,
   "Title - Artist" header lines, `{Member}` tags, and KuGou's block of
   "Label：value" credit lines. Credits are matched by shape, not keywords,
   but only before the first run of 3 real lyric lines and after the last, so
   a lyric that contains a colon survives.
5. **Render.** `inject()` hides YTM's lyrics shelf and mounts `#ytsl-container`
   next to it. There are four modes: `lines`, `words` (Follow Along), `plain`
   (static fallback) and `empty`. A small credits footer names the source.
6. **Verify.** If YTM has its own lyrics (LyricFind), `matchReferenceRange()`
   scores ours against them:
   - 80% or more: trim to the matched range (drops anything the parser missed)
   - under 30% once the 4s grace period has passed: wrong song, discard and show YTM's
   - in between: keep as-is (different line breaks, translations, ad-libs)
   - all Latin vs mostly Hangul/Kana/Han: romanized upload, never a wrong
     song; `replaceWithNativeScript()` tries KuGou for the original script
   - mostly in a script YTM's lyrics barely use (`isTranslation()`): a
     translation, discarded at once

   Chinese and Japanese have no spaces, so `matchTokens()` compares them as
   overlapping character pairs, after `foldToSimplified()` (YTM often shows
   traditional characters where the sources have simplified).

   A rejection isn't the end: `rejectSyncedLyrics()` keeps KuGou's word-synced
   lyrics if they match on their own, and otherwise `recoverFromReference()`
   scores LRCLib's search results (and KuGou, if it wasn't the rejected
   source) against YTM's lyrics and switches to the best confident match.
   LRCLib's single best match can be a mislabeled upload of another song.
7. **Highlight.** `tick()` runs on `requestAnimationFrame` and binary-searches
   the current line using the player time. Clicking a line seeks. Arabic and
   Hebrew lyrics get `dir="rtl"` per line.

## YouTube Music quirks (read before changing anything)

These were all confirmed on the live site, and each one caused a real bug.

- **`<video>.currentTime` is not the song position.** YTM plays a queue through
  one MSE timeline, so after an auto-advance the video clock keeps counting from
  the previous song. Its `duration` can report the next song before the switch,
  and setting `currentTime` seeks into the previous song's audio. Always go
  through `page-bridge.js` (`movie_player.getCurrentTime/getDuration/seekTo`).
  The isolated world can't call page methods, so the bridge answers synchronous
  DOM events (`ytsl:query`, `ytsl:seek`) and writes `data-ytsl-*` attributes.
- **The URL lags the DOM.** Expanding the player changes the DOM before the URL
  becomes `/watch`, and playing from search opens the player while the URL
  still says `/search`. Use `ytmusic-app-layout[player-ui-state]` instead
  (`PLAYER_PAGE_OPEN` / `PLAYER_BAR_ONLY`), and observe it.
- **Pages you left stay in the DOM.** Home's section list sits ahead of the
  player's in document order. Scope every selector to `#tab-renderer` (see
  `SEL`).
- **YTM's lyrics shelf can be stale.** It shows the previous song until its own
  fetch lands, or for good if it has nothing for this song. Its text at
  song-change time is recorded (`staleRefText`) and never scored.
- **Most YTM updates are attribute changes,** and childList observers won't
  see them. Anything time-based (the verification grace) needs its own timer.

## The worker

`/lyrics` returns LRC and `/words` returns parsed KRC (KuGou's encrypted
word-timed format: XOR key, then zlib). `pickCandidate()` chooses among
KuGou's search results:

- the song name must share a word with the title (otherwise a search that only
  matched the artist returns their other songs)
- same artist preferred, but not required (names can differ by script)
- within 3s of the track length, in KuGou's ranking order
- skip version markers (Ver., Live, Remix, Sped Up...) the title doesn't have
- length relaxes to 15s at most
- `alternateTitles()` retries with the bracketed title ("그 애 참 싫다" in
  "Don't Like Her (그 애 참 싫다)") and with each side of a spaced dash ("点線"
  in "点線 - Dotted Line")

`/words` also carries KuGou's romanization from the KRC `[language:]` block,
aligned per word. It is kept only when it is almost all Latin: for Korean
KuGou gives Chinese phonetic characters instead. The worker also serves
`worker/assets/` as static files, which Cloudflare doesn't count against the
request limit.

Deploy with `cd worker && bunx wrangler deploy`. Free-tier limits are in the
README.

## Romanization

The translate button in the panel toggles it. Where it comes from:

- **Japanese**, and Cantonese where KuGou has it: KuGou's own romanization
  from `/words`.
- **Korean**: `romanizeKorean()`, Revised Romanization with the sound changes
  across syllable boundaries (liaison, nasalization, ㄹ rules, aspiration,
  palatalization). No data file.
- **Mandarin**: `pinyinPieces()`, a greedy longest match (up to 4 characters)
  against `pinyin-v1.json`. The file maps every character to its default
  reading, plus the phrases whose reading differs from those defaults (长大
  zhǎng dà, 银行 yín háng). It is downloaded once, after the user agrees, and
  kept in `chrome.storage.local`. A song with any kana is treated as Japanese
  and gets no pinyin.

Both data files are generated:

```
scripts/build-pinyin.py      # worker/assets/pinyin-v1.json, then redeploy the worker
scripts/build-hanzi-fold.py  # hanzi-fold.js
```

They download Unihan from unicode.org and, for pinyin, CC-CEDICT from mdbg.
If unicode.org is unreachable, pass `--unihan /usr/share/unicode/Unihan.zip`
(Arch's `unicode-character-database` package). Licenses are in the README.

## Debugging

Open DevTools on music.youtube.com and filter the console by `[ytsl]`. Each
song logs per-source timing, the winner, and the reference match score. The
collapsed "reference match detail" group has a per-line table of what matched
what.

## Building

`scripts/build.sh` writes `dist/ytm-plus-<version>.zip` (for the Chrome Web
Store), a signed `.crx`, and `dist/SHA256SUMS`. The signing key defaults to
`~/.config/ytm-plus/ytm-plus.pem`, override with `YTM_PLUS_KEY`, and is created
on first run. Keep it safe and out of the repo: it determines the extension ID
for self-hosted installs. `CHROME= scripts/build.sh` builds the zip only (what
CI does).

## Releasing

1. Bump `version` in `manifest.json` and commit.
2. Tag and push: `git tag -a vX.Y.Z -m vX.Y.Z && git push origin main --follow-tags`.

`.github/workflows/release.yml` then builds, creates the GitHub Release with
the packages and `SHA256SUMS`, uploads the zip to the Chrome Web Store and
submits it for review; it goes live once approved. It logs in to Google
through Workload Identity Federation, so there is no key in the repo. It needs
the repository variable `CWS_PUBLISHER_ID`, and the secret `CRX_KEY` (the
signing key) to attach a `.crx`.

## Verifying the store package

`scripts/verify-store.sh` downloads what the Chrome Web Store serves and checks
every file against the matching tag's source. The store adds a signature
(`_metadata/`) and an `update_url` in `manifest.json`; nothing else may differ.
A daily workflow runs the same check.
