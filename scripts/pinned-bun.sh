#!/bin/sh
# The Bun guest-agent/components.json pins, for this machine, into <dir>:
# downloaded from oven-sh/bun's release and checked against the pinned sha256
# (as scripts/package.sh does for the Bun it ships). Workflow jobs that hold
# keys run this Bun by its absolute path, never one already on the runner
# (a host runner's ~/.bun persists between jobs) or from the Actions cache.
#   scripts/pinned-bun.sh <dir>     prints BUN=<dir>/bun (for $GITHUB_ENV)
# Needs python3, curl and unzip; runs no Bun itself.
set -eu
dir=$1
here=$(cd "$(dirname "$0")/.." && pwd)
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) key=x64 ;;
  Linux-aarch64) key=arm64 ;;
  Darwin-x86_64) key=darwin-x64 ;;
  Darwin-arm64) key=darwin-arm64 ;;
  *) echo "pinned-bun.sh: no pinned Bun for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
read -r version asset want <<EOT
$(python3 - "$here/guest-agent/components.json" "$key" <<'PY'
import json, sys
bun = next(c for c in json.load(open(sys.argv[1]))["components"] if c["id"] == "bun")
key = sys.argv[2]
print(bun["version"], bun["upstream"]["assets"][key], bun["sha256"][key])
PY
)
EOT
mkdir -p "$dir"
zip="$dir/$asset"
curl -fsSL -o "$zip" "https://github.com/oven-sh/bun/releases/download/bun-v$version/$asset"
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$zip" | cut -d' ' -f1); else got=$(shasum -a 256 "$zip" | cut -d' ' -f1); fi
[ "$got" = "$want" ] || { echo "pinned-bun.sh: $asset is $got, not the pinned $want" >&2; exit 1; }
unzip -o -j -q "$zip" '*/bun' -d "$dir"
rm -f "$zip"
chmod 755 "$dir/bun"
[ "$("$dir/bun" --version)" = "$version" ] || { echo "pinned-bun.sh: $dir/bun is not Bun $version" >&2; exit 1; }
echo "BUN=$dir/bun"
