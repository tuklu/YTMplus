# YTM+

Time-synced lyrics for YouTube Music, inside YTM's own Lyrics tab. The current
line lights up as the song plays, clicking a line seeks to it, and Follow Along
highlights word by word when word timing exists for the song. The translate
button in the panel adds romanization under Korean, Japanese and Chinese
lyrics (pinyin after a one-time dictionary download).

Lyrics come from [LRCLib](https://lrclib.net) and KuGou. When YouTube Music has
its own lyrics for the song, YTM+ checks against them to drop credit lines and
catch wrong-song matches.

## Install

- [Chrome Web Store](https://chromewebstore.google.com/detail/hfdghbkkhnlededmkjjmjogbnogflhhk)
- Manual: grab the zip from [Releases](https://github.com/tuklu/YTMplus/releases),
  unzip, open `chrome://extensions`, turn on Developer mode, "Load unpacked",
  pick the folder

## Free

YTM+ is free and stays free. The only running cost is the small Cloudflare
Worker that relays KuGou lookups, and it runs on Cloudflare's free tier
(100,000 requests a day, one or two per song). If usage ever outgrows that, a
donation link may show up to cover the paid tier. No features will ever be
paywalled.

## Privacy

No accounts, no analytics, nothing stored off your machine. The song title and
artist are sent to the lyrics providers to find lyrics. Details in
[PRIVACY.md](PRIVACY.md).

## Contributing

Open an issue first and discuss the change there; PRs without one may be
closed. Bug reports help most with the song, artist, and the `[ytsl]` lines
from the DevTools console on music.youtube.com.

[ARCHITECTURE.md](ARCHITECTURE.md) explains how it works under the hood and
the YouTube Music quirks it works around, so start there. CI checks syntax,
the manifest, and that the extension packages; run `scripts/build.sh` locally
before opening a PR.

## License

[GPL-3.0-or-later](LICENSE). Not affiliated with YouTube or Google.

Bundled and served data has its own licenses:

- `hanzi-fold.js` and the pinyin dictionary's character readings come from the
  [Unicode Unihan database](https://www.unicode.org/charts/unihan.html),
  [Unicode License v3](https://www.unicode.org/license.txt).
- The pinyin dictionary's phrase readings come from
  [CC-CEDICT](https://cc-cedict.org), so the dictionary file
  (`worker/assets/pinyin-v1.json`) is distributed under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
