#!/usr/bin/env bash
# Checks that the extension the Chrome Web Store serves is this repo's source:
# every file must match the release tag byte for byte. The store adds
# _metadata/ (its own signature) and an update_url in manifest.json; those are
# the only differences allowed.
set -euo pipefail

cd "$(dirname "$0")/.."

readonly EXTENSION_ID=hfdghbkkhnlededmkjjmjogbnogflhhk
readonly CRX_URL="https://clients2.google.com/service/update2/crx?response=redirect&prodversion=140.0&acceptformat=crx3&x=id%3D${EXTENSION_ID}%26uc"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -sfL -o "$work/store.crx" "$CRX_URL"
[[ $(head -c 4 "$work/store.crx") == Cr24 ]] || { echo "not a CRX: $CRX_URL" >&2; exit 1; }
# CRX3 layout: "Cr24", format version and header length (uint32 LE), header, zip.
header_len=$(od -An -tu4 -j8 -N4 "$work/store.crx" | tr -d ' ')
tail -c +$((13 + header_len)) "$work/store.crx" > "$work/store.zip"
mkdir "$work/store"
unzip -q "$work/store.zip" -d "$work/store"

tag="v$(jq -r .version "$work/store/manifest.json")"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null ||
  { echo "store serves $tag but this repo has no such tag (try: git fetch --tags)" >&2; exit 1; }
echo "Chrome Web Store serves $tag, comparing with the $tag source"

# The packaged file list comes from the tag's own build script.
package_paths=$(git show "$tag:scripts/build.sh" | sed -n 's/^readonly FILES=(\(.*\))$/\1/p')
# shellcheck disable=SC2086 # word splitting intended: one path per word
expected=$(git ls-tree -r --name-only "$tag" -- $package_paths | sort)
served=$(cd "$work/store" && find . -type f ! -path './_metadata/*' | sed 's|^\./||' | sort)

failed=0
if [[ "$expected" != "$served" ]]; then
  echo "FAIL file list differs (< source, > store):"
  diff <(echo "$expected") <(echo "$served") || true
  failed=1
fi

while read -r path; do
  [[ "$path" == manifest.json || ! -f "$work/store/$path" ]] && continue
  if cmp -s <(git show "$tag:$path") "$work/store/$path"; then
    echo "ok   $path"
  else
    echo "FAIL $path"
    failed=1
  fi
done <<< "$expected"

if diff <(git show "$tag:manifest.json" | jq -S .) <(jq -S 'del(.update_url)' "$work/store/manifest.json") >/dev/null; then
  echo "ok   manifest.json (ignoring the store's update_url)"
else
  echo "FAIL manifest.json"
  failed=1
fi

if (( failed )); then
  echo "The Chrome Web Store package does NOT match the $tag source." >&2
  exit 1
fi
echo "The Chrome Web Store package matches the $tag source."
