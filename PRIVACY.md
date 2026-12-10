# Privacy Policy

Last updated: 2026-12-10

YTM+ is a browser extension that shows time-synced lyrics on
music.youtube.com. It has no accounts, no analytics, no ads and no tracking.

## What it reads

On music.youtube.com only, YTM+ reads:

- the title, artist and length of the song that is playing
- the playback position, to highlight the current line
- the lyrics YouTube Music itself shows for the song, if any

The playback position and YouTube Music's lyrics never leave your browser. They
are only used on the page to sync and to check the fetched lyrics.

## What it sends, and to whom

To find lyrics, the song's title, artist and length are sent to:

- **LRCLib** (`lrclib.net`), a public lyrics database. Its own privacy terms apply.
- **The YTM+ lyrics relay** (`ytm-lyrics-proxy.jisnukalita.workers.dev`), a
  Cloudflare Worker run by the YTM+ developer. It forwards the lookup to KuGou
  (`kugou.com`) and returns the lyrics. It stores nothing and keeps no logs of
  its own. Cloudflare processes the request as the hosting provider, under its
  own privacy policy.

For Chinese pinyin, a dictionary file is downloaded once from the same relay,
only after you agree to it in the lyrics panel. That request contains nothing
about you or the song.

Nothing else is sent: no account details, no browsing history, no identifiers.
As with any web request, these services see your IP address.

## What it stores

Your settings (Synced Lyrics, Follow Along and romanization, each on or off),
the pinyin dictionary if you downloaded it, and the lyrics of songs you played
in the last 30 days are kept in your browser's local extension storage. The
lyrics are kept so a replay needs no lookup; a song not played for 30 days is
deleted. Removing the extension removes all of it.

## Selling and sharing

No data is sold, shared for advertising, or used for anything except finding
and showing lyrics.

## Changes and contact

Changes to this policy will be made in this file, with the date above updated.
Questions: open an issue at https://github.com/tuklu/YTMplus/issues
