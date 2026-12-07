#!/usr/bin/env bash
# Brings vendor/pixelfx up to date with github.com/patch-gg/pixelfx (the Sync pixelfx workflow runs it every 6 hours)
# and rewrites the effect list Claude sees (worker/src/pixelfx-catalog.js). The workflow only commits if npm test passes.
# The gallery (with the Patch font, which isn't MIT) and the preview images are left out; if pixelfx stops being MIT, it stops.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
git clone -q --depth 1 https://github.com/patch-gg/pixelfx "$tmp/pfx"
head -3 "$tmp/pfx/LICENSE" | grep -q "MIT License" || { echo "::error::pixelfx is no longer MIT licensed: not syncing"; exit 1; }
[ -f "$tmp/pfx/src/core/index.js" ] && [ -f "$tmp/pfx/docs/CATALOG.md" ] || { echo "::error::pixelfx changed its layout"; exit 1; }
lib="$here/vendor/pixelfx"
rm -rf "$lib"; mkdir -p "$lib/docs"
git -C "$tmp/pfx" archive HEAD src skills LICENSE NOTICE.md | tar -x -C "$lib"
cp "$tmp/pfx/docs/AUTHORING.md" "$tmp/pfx/docs/CATALOG.md" "$lib/docs/"
git -C "$tmp/pfx" rev-parse HEAD > "$lib/UPSTREAM"
node "$here/scripts/pixel/catalog.mjs"
echo "pixelfx $(git -C "$tmp/pfx" rev-parse --short HEAD)"
