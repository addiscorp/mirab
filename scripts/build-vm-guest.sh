#!/bin/sh
# Build the microVM guest without root on the host, entirely inside docker
# (Colima on macOS), for the docker host's architecture:
#   <out>/mirab-guest-agent   static musl guest agent (guest-agent/)
#   <out>/rootfs.ext4         guest-agent/rootfs.Dockerfile as an ext4 image, its agent
#                             CLIs checked (guest-agent/tools-check.sh)
#   <out>/dpkg.tsv            the rootfs's Ubuntu packages, `<package>\t<version>`
#   <out>/Image               arm64: the vz guest kernel (guest-agent/kernel-arm64-vz.config)
#   <out>/bzImage, vmlinux    x86_64: one kernel (guest-agent/kernel-x86_64.config),
#                             bzImage for vz on Intel Macs, vmlinux for Firecracker
# Each stage is skipped when its output exists; delete the file to rebuild it.
# Files go in and out with `docker cp`, never a bind mount: Colima only shares
# $HOME with its VM, and a checkout can live anywhere.
#   scripts/build-vm-guest.sh <out> [rootfs size, default 3G]
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
size=${2:-3G}
# Every pinned version and sha256 comes from guest-agent/components.json via
# scripts/guest-components.ts (APS 29), so the Dockerfile and build script
# cannot drift.
guest_env=$(bun "$here/scripts/guest-components.ts" --shell)
eval "$guest_env"
tag="mirab-guest-$$"
src=''
# The rootfs image is this run's own (another build may be running), and goes
# once the ext4 is out.
image=''
cleanup() {
  docker rm -f "$tag-agent" "$tag-kernel" >/dev/null 2>&1 || true
  [ -z "$image" ] || docker rmi -f "$image" >/dev/null 2>&1 || true
  [ -z "$src" ] || rm -rf "$src"
  rm -f "$out/mirab-guest-agent.part" "$out/rootfs.ext4.part" "$out/dpkg.tsv.part" "$out/Image.part" "$out/bzImage.part" "$out/vmlinux.part"
}
trap cleanup EXIT INT TERM

# Runs <script> in a new container of <image> named <name>, after copying
# each <src>:<dest> pair in; the container is kept for `docker cp` out.
run_in() {
  name=$1 image=$2 script=$3
  shift 3
  docker create --name "$name" "$image" sh -euc "$script" >/dev/null
  for pair in "$@"; do docker cp "${pair%%:*}" "$name:${pair#*:}"; done
  docker start -a "$name"
}

if [ ! -s "$out/mirab-guest-agent" ]; then
  # The agent compiles in src/isolation/guest-protocol.json, so it needs both.
  src=$(mktemp -d "${TMPDIR:-/tmp}/mirab-guest-src.XXXXXX")
  mkdir -p "$src/src/isolation" "$src/guest-agent"
  cp -R "$here/guest-agent/Cargo.toml" "$here/guest-agent/Cargo.lock" "$here/guest-agent/src" "$src/guest-agent/"
  cp "$here/src/isolation/guest-protocol.json" "$src/src/isolation/"
  run_in "$tag-agent" rust:1-alpine '
    apk add -q musl-dev
    CARGO_TARGET_DIR=/build cargo build -q --release --locked --manifest-path /src/guest-agent/Cargo.toml
    cp /build/release/mirab-guest-agent /mirab-guest-agent' "$src/.:/src"
  docker cp "$tag-agent:/mirab-guest-agent" "$out/mirab-guest-agent.part"
  mv "$out/mirab-guest-agent.part" "$out/mirab-guest-agent"
  rm -rf "$src"
  src=''
fi
file "$out/mirab-guest-agent"

build_rootfs_image() {
  ctx=$1
  build_args=$(bun "$here/scripts/guest-components.ts" --docker-args)
  set --
  old_ifs=$IFS
  IFS='
'
  for arg in $build_args; do
    [ -n "$arg" ] && set -- "$@" --build-arg "$arg"
  done
  IFS=$old_ifs
  docker build -q "$@" -t "$image" "$ctx" >/dev/null
}

if [ ! -s "$out/rootfs.ext4" ]; then
  ctx="$out/rootfs-context"
  mkdir -p "$ctx"
  cp "$here/guest-agent/rootfs.Dockerfile" "$ctx/Dockerfile"
  cp "$here/guest-agent/init-mirab.sh" "$out/mirab-guest-agent" "$ctx/"
  # Each agent CLI's package.json and bun.lock, and nothing else from its
  # directory (a local node_modules stays out of the image).
  bun "$here/scripts/guest-components.ts" --tools >"$ctx/tools.tsv"
  while IFS='	' read -r id dir version; do
    mkdir -p "$ctx/tools/$id"
    cp "$here/$dir/package.json" "$here/$dir/bun.lock" "$ctx/tools/$id/"
    eval "${id}_version=\$version"
  done <"$ctx/tools.tsv"
  image="$tag-rootfs"
  build_rootfs_image "$ctx"
  # Bun installed exactly each lockfile's packages for this platform: a
  # platform package that 404'd is only a warning to Bun, and a lockfile
  # without libc fields installs the musl build too.
  case "$(docker info --format '{{.Architecture}}')" in
    x86_64) tool_arch=x64 ;;
    aarch64) tool_arch=arm64 ;;
    *) echo "build-vm-guest: no agent CLIs for this architecture" >&2; exit 1 ;;
  esac
  docker run --rm --network none "$image" bun -e '
    const fs = require("fs"); const out = {};
    for (const id of fs.readdirSync("/opt/tools")) {
      const nm = "/opt/tools/" + id + "/node_modules"; const list = [];
      for (const e of fs.readdirSync(nm)) {
        if (e.startsWith(".")) continue;
        const names = e.startsWith("@") ? fs.readdirSync(nm + "/" + e).map((n) => e + "/" + n) : [e];
        for (const n of names) {
          const p = JSON.parse(fs.readFileSync(nm + "/" + n + "/package.json", "utf8"));
          list.push({ name: n, package: p.name, version: p.version });
        }
      }
      out[id] = list;
    }
    console.log(JSON.stringify(out));' >"$ctx/installed.json"
  bun "$here/scripts/guest-components.ts" --check-installed "$tool_arch" "$ctx/installed.json"
  # Each agent CLI makes a real tool call, offline, as the runtime user, with
  # Ava's flags, against a stand-in model API (guest-agent/tools-check.sh,
  # also run inside a VM by src/task.e2e.test.ts).
  docker run --rm -i --network none --user 1000:1000 "$image" \
    sh -s "$codex_version" "$claude_version" <"$here/guest-agent/tools-check.sh"
  # Every Ubuntu package the image has, with its version, for the release's
  # inventory (guest-components.ts --publish).
  docker run --rm --network none "$image" \
    dpkg-query -W -f='${Package}\t${Version}\n' >"$out/dpkg.tsv.part"
  mv "$out/dpkg.tsv.part" "$out/dpkg.tsv"
  cid=$(docker create "$image")
  # The filesystem goes in on stdin and the image comes out on stdout as a
  # sparse tar (GNU tar -S), so the mostly empty image stays sparse on the host.
  docker export "$cid" | docker run --rm -i alpine:3 sh -euc "
    apk add -q e2fsprogs tar >&2
    mkdir /r && tar -x -C /r
    printf '127.0.0.1 localhost\n::1 localhost\n' > /r/etc/hosts
    printf 'nameserver 1.1.1.1\n' > /r/etc/resolv.conf
    truncate -s $size /rootfs.ext4.part
    # Fixed UUID, hash seed and filesystem timestamps.
    E2FSPROGS_FAKE_TIME=0 mke2fs -q -t ext4 -L mirab-root -U 6b1d0b9e-3f1a-4c5e-9a57-67696c64766d \\
      -E hash_seed=6b1d0b9e-3f1a-4c5e-9a57-67696c64766d,root_owner=0:0 -d /r -F /rootfs.ext4.part >&2
    tar -cSf - -C / rootfs.ext4.part" | tar -xSf - -C "$out"
  docker rm -f "$cid" >/dev/null
  docker rmi "$image" >/dev/null
  image=''
  mv "$out/rootfs.ext4.part" "$out/rootfs.ext4"
fi
ls -l "$out/rootfs.ext4"

case "$(docker info --format '{{.Architecture}}')" in
  aarch64) arch=arm64 config=kernel-arm64-vz.config image=arch/arm64/boot/Image file=Image also='' ;;
  x86_64) arch=x86_64 config=kernel-x86_64.config image=arch/x86/boot/bzImage file=bzImage also=vmlinux ;;
  *) arch='' ;;
esac
if [ -n "$arch" ] && { [ ! -s "$out/$file" ] || { [ -n "$also" ] && [ ! -s "$out/$also" ]; }; }; then
  run_in "$tag-kernel" debian:trixie-slim "
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      build-essential flex bison bc curl xz-utils ca-certificates libelf-dev >/dev/null
    cd /root && curl -fsSL -o linux.tar.xz https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$kernel.tar.xz
    echo '$kernel_sha256  linux.tar.xz' | sha256sum -c - >/dev/null
    tar -xJf linux.tar.xz
    cd linux-$kernel
    KCONFIG_ALLCONFIG=/kernel.config make -s ARCH=$arch allnoconfig
    missing=''
    for o in \$(grep -o '^CONFIG_[A-Z0-9_]*=y' /kernel.config | cut -d= -f1); do
      grep -q \"^\$o=y\" .config || missing=\"\$missing \$o\"
    done
    [ -z \"\$missing\" ] || { echo \"kernel config: did not stick:\$missing\" >&2; exit 1; }
    make -s ARCH=$arch -j\$(nproc) $(basename $image) $also
    cp .config /kernel.built.config
    cp $image /kernel.out
    # The same compile's ELF image, for Firecracker.
    if [ -n '$also' ]; then cp $also /kernel.also; fi" "$here/guest-agent/$config:/kernel.config"
  docker cp "$tag-kernel:/kernel.built.config" "$out/$file.config"
  if [ -n "$also" ]; then
    docker cp "$tag-kernel:/kernel.also" "$out/$also.part"
    mv "$out/$also.part" "$out/$also"
  fi
  docker cp "$tag-kernel:/kernel.out" "$out/$file.part"
  mv "$out/$file.part" "$out/$file"
fi
ls -l "$out"
