'use strict';

// Runs in the page's own JS world (manifest "world": "MAIN") because YTM's
// player API lives on the #movie_player element's page-side object, which the
// isolated content script can't see. See queryPlayer() in content.js.
(() => {
  const player = () => document.getElementById('movie_player');

  document.addEventListener('ytsl:query', () => {
    const p = player();
    const root = document.documentElement;
    if (typeof p?.getCurrentTime !== 'function') {
      delete root.dataset.ytslTime;
      delete root.dataset.ytslDuration;
      return;
    }
    root.dataset.ytslTime = p.getCurrentTime();
    root.dataset.ytslDuration = p.getDuration();
  });

  document.addEventListener('ytsl:seek', e => {
    if (Number.isFinite(e.detail)) player()?.seekTo?.(e.detail, true);
  });
})();
