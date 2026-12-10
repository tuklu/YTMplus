#!/usr/bin/env bash
# Packages the extension: dist/ytm-plus-<version>.zip for the Chrome Web Store,
# a signed dist/ytm-plus-<version>.crx for self-hosted installs, and
# dist/SHA256SUMS covering both packages and every file inside them.
set -euo pipefail

cd "$(dirname "$0")/.."

readonly FILES=(manifest.json hanzi-fold.js romanize.js lyrics-cache.js content.js page-bridge.js styles.css popup.html popup.css popup.js icons LICENSE)
readonly KEY="${YTM_PLUS_KEY:-$HOME/.config/ytm-plus/ytm-plus.pem}"
readonly CHROME="${CHROME-$(command -v chromium || command -v google-chrome-stable || command -v google-chrome || true)}"

version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' manifest.json)
stage="dist/ytm-plus"

# dist/store holds the Web Store images, so only clear what this script makes.
rm -rf "$stage" dist/ytm-plus-* dist/SHA256SUMS
mkdir -p "$stage"
cp -r "${FILES[@]}" "$stage/"

(cd "$stage" && zip -qr "../ytm-plus-$version.zip" .)
echo "dist/ytm-plus-$version.zip"

# manifest.json is left out of the per-file sums: the Web Store adds an
# update_url to it, so the store's copy never matches (verify-store.sh
# compares it field by field instead).
write_checksums() {
  (
    cd dist
    sha256sum ytm-plus-"$version".*
    find ytm-plus -type f ! -name manifest.json | sort | xargs sha256sum
  ) > dist/SHA256SUMS
  echo "dist/SHA256SUMS"
}

if [[ -z "$CHROME" ]]; then
  echo "skipping .crx: CHROME is empty or no browser was found" >&2
  write_checksums
  exit 0
fi

if [[ ! -f "$KEY" ]]; then
  mkdir -p "$(dirname "$KEY")"
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEY" 2>/dev/null
  chmod 600 "$KEY"
  echo "created signing key $KEY (back it up: it fixes the extension ID)" >&2
fi

"$CHROME" --headless=new --no-message-box \
  --pack-extension="$PWD/$stage" --pack-extension-key="$KEY" >/dev/null 2>&1 || true
[[ -f dist/ytm-plus.crx ]] || { echo "crx packing failed" >&2; exit 1; }
mv dist/ytm-plus.crx "dist/ytm-plus-$version.crx"
echo "dist/ytm-plus-$version.crx"
write_checksums
