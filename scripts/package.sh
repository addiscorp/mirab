#!/bin/sh
# One platform's mirab, as the release ships it:
#   scripts/package.sh <linux-x64|darwin-x64|darwin-arm64> <release> <out dir> [<vz dir>] [<guest floor>]
# <out>/mirab-<platform>.tar.gz holds
#   bin/mirab          the command (a launcher)
#   libexec/bun        Bun, pinned by sha256 (guest-agent/components.json)
#   libexec/firecracker  Linux only, pinned by sha256 (scripts/firecracker.json)
#   libexec/mirab-vz   macOS only, the vz helper release.yml built for this
#                      platform (<vz dir>/<platform>/mirab-vz.gz; ad hoc signed,
#                      an app embedding mirab signs it with its own identity)
#   lib/               mirab's source, release.json and node_modules
# lib/release.json stamps `guest_keys`, the sha256 of each mirab-guest public
# key in this source (LMS and ML-DSA-87, src/isolation/guest-keys.ts): mirab
# refuses every guest image if its stamp names others. A source without
# usable keys is never packaged. With a <guest floor> (release.yml: the
# verified mirab-guest latest when packaging) it also stamps `guest_floor`:
# that mirab takes no older image from a pointer. The guest image itself is not in the
# archive or pinned by it: mirab fetches mirab-guest's latest and verifies
# both its signatures with those keys. Without a <vz dir> a macOS archive ships no
# mirab-vz: fine for a local build, never for a release (release.yml always
# passes it; its smoke job checks the archive uses its own).
# Needs bun (and the checkout's node_modules), curl, unzip and tar on the
# build machine.
set -eu
platform=$1 release=$2 out=$3 vz=${4:-} floor=${5:-}
here=$(cd "$(dirname "$0")/.." && pwd)
stage="$out/mirab-$platform"
case "$platform" in linux-x64|darwin-x64|darwin-arm64) ;; *) echo "no such platform: $platform" >&2; exit 1 ;; esac
rm -rf "$stage" && mkdir -p "$stage/bin" "$stage/libexec" "$stage/lib"
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
field() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(eval('d'+sys.argv[2]))" "$1" "$2"; }

# mirab itself: the tracked source, and which release this is.
(cd "$here" && git archive --format=tar HEAD package.json bun.lock tsconfig.json src) | tar -xf - -C "$stage/lib"
commit=$(cd "$here" && git rev-parse HEAD)
guest_keys=$(cd "$here" && bun -e "import { GUEST_PUBLIC_KEYS, guestKeyFingerprints, guestKeysProblem } from './src/isolation/guest-image'; const p = guestKeysProblem(GUEST_PUBLIC_KEYS); if (p) { console.error('package.sh: ' + p); process.exit(1) } const f = guestKeyFingerprints(GUEST_PUBLIC_KEYS); console.log(JSON.stringify({ lms: f.lms, mldsa87: f.mldsa87 }))")
floor_field=""
if [ -n "$floor" ]; then
  case "$floor" in v[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9]*) ;; *) echo "package.sh: $floor is not a mirab-guest version" >&2; exit 1 ;; esac
  floor_field=$(printf ',\n  "guest_floor": "%s"' "$floor")
fi
printf '{\n  "version": "%s",\n  "platform": "%s",\n  "commit": "%s",\n  "guest_keys": %s%s\n}\n' "$release" "$platform" "$commit" "$guest_keys" "$floor_field" > "$stage/lib/release.json"
# Its modules (node-pty carries prebuilt binaries for every platform).
(cd "$stage/lib" && bun install --production --frozen-lockfile --ignore-scripts >/dev/null)

# Bun, pinned in guest-agent/components.json (single source with the guest image).
bun_key=$platform
[ "$platform" = linux-x64 ] && bun_key=x64
bun_field() {
  python3 - "$here/guest-agent/components.json" "$bun_key" "$1" <<'PY'
import json, sys
inv = json.load(open(sys.argv[1]))
bun = next(c for c in inv["components"] if c["id"] == "bun")
key, kind = sys.argv[2], sys.argv[3]
if kind == "version":
    print(bun["version"])
elif kind == "zip":
    asset = bun["upstream"]["assets"][key]
    assert asset.endswith(".zip"), f"unexpected bun asset {asset}"
    print(asset[:-4])
elif kind == "sha256":
    print(bun["sha256"][key])
else:
    raise SystemExit(f"unknown bun_field kind: {kind}")
PY
}
bun_version=$(bun_field version)
zip=$(bun_field zip)
want=$(bun_field sha256)
curl -fsSL -o "$out/$zip.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$bun_version/$zip.zip"
[ "$(sha "$out/$zip.zip")" = "$want" ] || { echo "bun $zip.zip does not match its pinned sha256" >&2; exit 1; }
unzip -p "$out/$zip.zip" "$zip/bun" > "$stage/libexec/bun" && chmod 755 "$stage/libexec/bun"
rm "$out/$zip.zip"

# Firecracker on Linux, pinned; mirab looks for it next to Bun (firecracker.ts).
if [ "$platform" = linux-x64 ]; then
  url=$(field "$here/scripts/firecracker.json" "['tarball']")
  want=$(field "$here/scripts/firecracker.json" "['sha256']")
  version=$(field "$here/scripts/firecracker.json" "['version']")
  curl -fsSL -o "$out/firecracker.tgz" "$url"
  [ "$(sha "$out/firecracker.tgz")" = "$want" ] || { echo "firecracker does not match its pinned sha256" >&2; exit 1; }
  tar -xzf "$out/firecracker.tgz" -C "$out" "release-v$version-x86_64/firecracker-v$version-x86_64"
  mv "$out/release-v$version-x86_64/firecracker-v$version-x86_64" "$stage/libexec/firecracker"
  chmod 755 "$stage/libexec/firecracker" && rm -rf "$out/firecracker.tgz" "$out/release-v$version-x86_64"
fi

# The vz helper on a Mac, the one release.yml built for it (staged with its
# sha256, checked when fetched; the smoke job checks mirab uses it).
case "$platform" in darwin-*)
  if [ -n "$vz" ]; then
    gzip -dc "$vz/$platform/mirab-vz.gz" > "$stage/libexec/mirab-vz.part"
    chmod 755 "$stage/libexec/mirab-vz.part"
    mv "$stage/libexec/mirab-vz.part" "$stage/libexec/mirab-vz"
  else
    echo "package.sh: no vz dir: mirab-$platform ships no mirab-vz" >&2
  fi
  ;;
esac

# The command: Bun running mirab, wherever the install lives (symlinks followed).
cat > "$stage/bin/mirab" <<'SH'
#!/bin/sh
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case "$link" in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
root=$(cd "$(dirname "$self")/.." && pwd -P)
exec "$root/libexec/bun" "$root/lib/src/mirab.ts" "$@"
SH
chmod 755 "$stage/bin/mirab"
tar -czf "$out/mirab-$platform.tar.gz" -C "$out" "mirab-$platform"
echo "$out/mirab-$platform.tar.gz"
