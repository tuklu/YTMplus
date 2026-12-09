'use strict';

const STORAGE_KEY = 'ytsl-v1';
const DEFAULTS    = { sync: true, followAlong: false };

let modes = { ...DEFAULTS };

// Follow Along only changes how synced lyrics render, so it means nothing
// while Synced Lyrics is off.
const isDisabled = mode => mode === 'followAlong' && !modes.sync;

function render() {
  document.querySelectorAll('.row[data-mode]').forEach(row => {
    const mode = row.dataset.mode;
    row.querySelector('.toggle').classList.toggle('on', !!modes[mode] && !isDisabled(mode));
    row.classList.toggle('disabled', isDisabled(mode));
    row.setAttribute('aria-disabled', String(isDisabled(mode)));
  });
}

document.querySelectorAll('.row[data-mode]').forEach(row => {
  row.addEventListener('click', () => {
    const mode = row.dataset.mode;
    if (isDisabled(mode)) return;
    modes[mode] = !modes[mode];
    chrome.storage.local.set({ [STORAGE_KEY]: modes });
    render();
  });
});

chrome.storage.local.get(STORAGE_KEY).then(result => {
  modes = { ...DEFAULTS, ...(result[STORAGE_KEY] || {}) };
  render();
});
