# Chrome Web Store submission

Upload `dist/ytm-plus-<version>.zip` (from `scripts/build.sh`). The Web Store
signs the package itself; the `.crx` is only for self-hosted installs.

## Store listing tab

**Name:** YTM+

**Summary** (from the manifest, 132 characters max):
Time-synced lyrics for YouTube Music.

**Category:** Entertainment

**Language:** English

**Description:**

```
Time-synced lyrics for YouTube Music, right inside the Lyrics tab.

- The current line lights up as the song plays
- Click any line to jump to it
- Follow Along: word-by-word highlighting when word timing is available
- Works across autoplay, skips and the mini player
- Cleans out production credits and other non-lyric lines
- Checks against YouTube Music's own lyrics to avoid showing the wrong song

Lyrics come from LRCLib and KuGou. Free, open source (GPL-3.0-or-later), no
accounts, no tracking.

Not affiliated with YouTube or Google.
```

**Screenshots:** `store/screenshots/*.png` (1280x800)

**Icon:** `icons/icon128.png`

**Homepage / support URL:** https://github.com/tuklu/ytMusicPatch

## Privacy practices tab

**Single purpose:**
Shows time-synced lyrics for the song playing on YouTube Music, inside its
Lyrics tab.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `storage` | Saves the user's two settings (Synced Lyrics, Follow Along) locally. |
| `https://music.youtube.com/*` | Reads the playing song and playback position, and shows the synced lyrics in the Lyrics tab. |
| `https://lrclib.net/*` | Looks up lyrics in the public LRCLib database. |
| `https://ytm-lyrics-proxy.jisnukalita.workers.dev/*` | The extension's own lyrics relay, which looks up KuGou lyrics (KuGou blocks browser requests). |

**Remote code:** No, I am not using remote code. (All JavaScript ships in the
package; the network only returns lyrics data.)

**Data usage:** what user data is collected:

- [x] **Website content**: the title, artist and length of the playing song are
  sent to LRCLib and the YTM+ relay to find lyrics.
- [ ] everything else (personally identifiable info, health, financial,
  authentication, personal communications, location, web history, user
  activity): not collected

**Certifications** (tick all three):

- [x] I do not sell or transfer user data to third parties, outside of the
  approved use cases
- [x] I do not use or transfer user data for purposes that are unrelated to my
  item's single purpose
- [x] I do not use or transfer user data to determine creditworthiness or for
  lending purposes

**Privacy policy URL:**
https://github.com/tuklu/ytMusicPatch/blob/main/PRIVACY.md
