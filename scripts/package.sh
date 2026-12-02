#!/bin/sh
# One platform's mirab, as the release ships it:
#   scripts/package.sh <linux-x64|darwin-x64|darwin-arm64> <release> <out dir> [<vm dir>]
# <out>/mirab-<platform>.tar.gz holds
#   bin/mirab          the command (a launcher)
#   libexec/bun        Bun, pinned by sha256 (guest-agent/components.json)
#   libexec/firecracker  Linux only, pinned by sha256 (scripts/firecracker.json)
#   libexec/mirab-vz   macOS only, the vz helper the VM manifest names (ad hoc
#                      signed; an app embedding mirab signs it with its own identity)
#   lib/               mirab's source, release.json and node_modules
# <vm dir> is the release's vm/: its manifest.json (and, for a Mac,
# <platform>/mirab-vz.gz). lib/release.json then pins that manifest's sha256
# (`vm_manifest`, scripts/vm-release.ts pins), and src/isolation/image.ts
# refuses any other. Without it the archive is unpinned and ships no
# mirab-vz: fine for a local build, never for a release (release.yml always
# passes it, and publish refuses an archive that pins nothing).
# Needs bun (and the checkout's node_modules, for vm-release.ts), curl, unzip
# and tar on the build machine.
set -eu
platform=$1 release=$2 out=$3 vm=${4:-}
here=$(cd "$(dirname "$0")/.." && pwd)
stage="$out/mirab-$platform"
case "$platform" in linux-x64|darwin-x64|darwin-arm64) ;; *) echo "no such platform: $platform" >&2; exit 1 ;; esac
rm -rf "$stage" && mkdir -p "$stage/bin" "$stage/libexec" "$stage/lib"
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
field() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(eval('d'+sys.argv[2]))" "$1" "$2"; }

# mirab itself: the tracked source, and which release this is.
(cd "$here" && git archive --format=tar HEAD package.json bun.lock tsconfig.json src) | tar -xf - -C "$stage/lib"
commit=$(cd "$here" && git rev-parse HEAD)
if [ -n "$vm" ]; then
  vm=$(cd "$vm" && pwd)
  pins=$(cd "$here" && bun scripts/vm-release.ts pins "$vm/manifest.json" "$release")
  printf '{\n  "version": "%s",\n  "platform": "%s",\n  "commit": "%s",\n  "vm_manifest": %s\n}\n' "$release" "$platform" "$commit" "$pins" > "$stage/lib/release.json"
else
  echo "package.sh: no vm dir: mirab-$platform is unpinned and ships no mirab-vz" >&2
  printf '{\n  "version": "%s",\n  "platform": "%s",\n  "commit": "%s"\n}\n' "$release" "$platform" "$commit" > "$stage/lib/release.json"
fi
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

# The vz helper on a Mac, the one the VM manifest names (checked there).
case "$platform" in darwin-*)
  if [ -n "$vm" ]; then
    (cd "$here" && bun scripts/vm-release.ts bundle-vz "$vm" "$platform" "$stage/libexec/mirab-vz")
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
