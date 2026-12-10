# How YTM+ works

A Manifest V3 extension with no build step and no dependencies. Plain JS files,
loaded as-is.

| File | Runs in | Job |
|---|---|---|
| `content.js` | music.youtube.com, isolated world | everything: song detection, lookup, parsing, verification, rendering, highlighting |
| `page-bridge.js` | music.youtube.com, page world (`"world": "MAIN"`) | relays YTM's player API (time, duration, seek) |
| `styles.css` | music.youtube.com | lyrics styling |
| `popup.*` | extension popup | the two toggles, saved to `chrome.storage.local` |
| `worker/worker.js` | Cloudflare Worker | KuGou lookups (KuGou blocks browser requests) |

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
3. **Fetch.** `raceSources()` queries LRCLib and the worker in parallel. The
   first synced result wins and the other is cancelled. If nothing is synced,
   the first plain text is kept as a fallback.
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
7. **Highlight.** `tick()` runs on `requestAnimationFrame` and binary-searches
   the current line using the player time. Clicking a line seeks.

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
- `alternateTitle()` retries with the bracketed title, e.g. "그 애 참 싫다" in
  "Don't Like Her (그 애 참 싫다)"

Deploy with `cd worker && bunx wrangler deploy`. Free-tier limits are in the
README.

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
