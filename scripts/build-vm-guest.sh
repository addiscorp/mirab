#!/bin/sh
# Build mirab-guest, the microVM guest, without root on the host, entirely
# inside docker (Colima on macOS), for the docker host's architecture:
#   <out>/mirab-guest-agent   static musl guest agent (guest-agent/)
#   <out>/rootfs.ext4         the base: guest-agent/rootfs.Dockerfile as an ext4 image
#   <out>/layers/<name>.sqfs  one read-only squashfs image (zstd) per tool layer:
#                             bun, and each agent CLI from its lockfile
#                             (guest-agent/layers.Dockerfile; APS 29 §1)
#   <out>/dpkg.tsv            the base's Ubuntu packages, `<package>\t<version>`
#   <out>/Image               arm64: the vz guest kernel (guest-agent/kernel-arm64-vz.config)
#   <out>/bzImage, vmlinux    x86_64: one kernel (guest-agent/kernel-x86_64.config),
#                             bzImage for vz on Intel Macs, vmlinux for Firecracker
# Each file is skipped when it exists; delete it to rebuild it. Whenever the
# base or a layer is built, the whole guest is put together in docker as a VM
# has it (base + every layer, linked by guest-agent/layers.sh) and each agent
# CLI makes a real tool call (guest-agent/tools-check.sh).
# Files go in and out with `docker cp` or a pipe, never a bind mount: Colima
# only shares $HOME with its VM, and a checkout can live anywhere.
#   scripts/build-vm-guest.sh <out> [rootfs size, default 3G]
# The release build (scripts/vm-release.ts) also sets:
#   MIRAB_GUEST_PARTS        which files to write: `rootfs`, `kernel` and layer
#                            names, space separated (default: all of them).
#                            dpkg.tsv and the checks happen either way.
#   MIRAB_GUEST_FRESH=1      build the base with no docker cache: today's
#                            Ubuntu packages
#   MIRAB_GUEST_KEEP_ROOTFS  a dpkg.tsv: when the base has exactly these
#                            packages, rootfs.ext4 isn't written (the release
#                            keeps the published base)
#
# The `recipe` blocks below are part of what each file is built from:
# scripts/vm-release.ts hashes a block into its file's input key, so a file
# is rebuilt and published again when its block changes, and only then.
# >>> recipe: common
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
size=${2:-3G}
# Every pinned version and sha256 comes from guest-agent/components.json via
# scripts/guest-components.ts (APS 29), so the Dockerfile and build script
# cannot drift.
guest_env=$(bun "$here/scripts/guest-components.ts" --shell)
eval "$guest_env"
# >>> recipe: pack
# Alpine, for the tools that pack the images (mke2fs, mksquashfs), by digest
# (3.24.3, every architecture), and each tool at its version: the same files
# then pack to the same bytes whenever and wherever this runs. To move one,
# change it here; apk refuses a version its release no longer carries.
alpine='alpine@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a'
alpine_e2fsprogs='e2fsprogs=1.47.4-r0'
alpine_squashfs='squashfs-tools=4.7.5-r0'
alpine_tar='tar=1.35-r5'
# <<< recipe: pack
tag="mirab-guest-$$"
src=''
# The docker images are this run's own (another build may be running), and go
# once the files are out.
images=''
layers=$(bun "$here/scripts/guest-components.ts" --layers | cut -f1 | tr '\n' ' ')
parts=" ${MIRAB_GUEST_PARTS-rootfs kernel $layers} "
wants() { case $parts in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
cleanup() {
  docker rm -f "$tag-agent" "$tag-kernel" "$tag-export" >/dev/null 2>&1 || true
  for i in $images; do docker rmi -f "$i" >/dev/null 2>&1 || true; done
  [ -z "$src" ] || rm -rf "$src"
  rm -f "$out/mirab-guest-agent.part" "$out/rootfs.ext4.part" "$out/dpkg.tsv.part" "$out/Image.part" "$out/bzImage.part" "$out/vmlinux.part"
  rm -f "$out"/layers/*.part 2>/dev/null || true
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
# <<< recipe: common

# docker build <dockerfile> <tag> [--target <stage>] with that file's build
# args from the inventory (and ROOTFS_IMAGE for the layers).
build_image() {
  dockerfile=$1 image=$2 which=$3
  shift 3
  build_args=$(bun "$here/scripts/guest-components.ts" --docker-args "$which")
  old_ifs=$IFS
  IFS='
'
  for arg in $build_args; do
    [ -n "$arg" ] && set -- "$@" --build-arg "$arg"
  done
  IFS=$old_ifs
  docker build -q "$@" -f "$ctx/$dockerfile" -t "$image" "$ctx" >/dev/null
  images="$images $image"
}

need_docker=''
[ -s "$out/dpkg.tsv" ] || need_docker=1
if wants rootfs && [ ! -s "$out/rootfs.ext4" ]; then need_docker=1; fi
for l in $layers; do
  if wants "$l" && [ ! -s "$out/layers/$l.sqfs" ]; then need_docker=1; fi
done
if [ -n "$need_docker" ]; then
  ctx="$out/rootfs-context"
  mkdir -p "$ctx" "$out/layers"
  cp "$here/guest-agent/rootfs.Dockerfile" "$here/guest-agent/layers.Dockerfile" \
    "$here/guest-agent/init-mirab.sh" "$here/guest-agent/layers.sh" "$out/mirab-guest-agent" "$ctx/"
  # Each agent CLI's package.json and bun.lock, and nothing else from its
  # directory (a local node_modules stays out of the image).
  bun "$here/scripts/guest-components.ts" --tools >"$ctx/tools.tsv"
  while IFS='	' read -r id dir version; do
    mkdir -p "$ctx/tools/$id"
    cp "$here/$dir/package.json" "$here/$dir/bun.lock" "$ctx/tools/$id/"
    eval "${id}_version=\$version"
  done <"$ctx/tools.tsv"
  # >>> recipe: rootfs
  # The base. MIRAB_GUEST_FRESH: no cache, so apt installs today's packages.
  if [ -n "${MIRAB_GUEST_FRESH:-}" ]; then
    build_image rootfs.Dockerfile "$tag-rootfs" rootfs --no-cache
  else
    build_image rootfs.Dockerfile "$tag-rootfs" rootfs
  fi
  # <<< recipe: rootfs
  # Every layer's stage, and all of them on the base as a VM has them.
  for l in $layers assembled; do
    build_image layers.Dockerfile "$tag-$l" layers --build-arg "ROOTFS_IMAGE=$tag-rootfs" --target "$l"
  done
  # The base holds no tool, no workerd and no Bun: they come only as layers.
  docker run --rm --network none "$tag-rootfs" sh -c '
    [ -z "$(ls -A /opt/tools)" ] || exit 1
    for c in bun workerd codex claude; do ! command -v "$c" >/dev/null || exit 1; done' || {
    echo "build-vm-guest: the base image holds a tool or Bun; they are layers" >&2
    exit 1
  }
  # Bun installed exactly each lockfile's packages for this platform: a
  # platform package that 404'd is only a warning to Bun, and a lockfile
  # without libc fields installs the musl build too.
  case "$(docker info --format '{{.Architecture}}')" in
    x86_64) tool_arch=x64 ;;
    aarch64) tool_arch=arm64 ;;
    *) echo "build-vm-guest: no agent CLIs for this architecture" >&2; exit 1 ;;
  esac
  docker run --rm --network none "$tag-assembled" bun -e '
    const fs = require("fs"); const out = {};
    for (const id of fs.readdirSync("/opt/tools")) {
      const nm = "/opt/tools/" + id + "/node_modules"; const list = [];
      if (!fs.existsSync(nm)) continue;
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
  docker run --rm -i --network none --user 1000:1000 "$tag-assembled" \
    sh -s "$codex_version" "$claude_version" <"$here/guest-agent/tools-check.sh"
  # workerd: runs offline as the runtime user (opt-in gateway layer).
  docker run --rm --network none --user 1000:1000 "$tag-assembled" workerd --version
  # A layer adds to the base and replaces none of it: hostile layers (one
  # after the guest agent, git, another layer's command; one after
  # /etc/passwd) are refused by the script init links layers with, and the
  # base is unchanged (guest-agent/layers-check.sh).
  docker run --rm -i --network none "$tag-assembled" sh -s <"$here/guest-agent/layers-check.sh"
  # Every Ubuntu package the base has, with its version, for the release's
  # inventory (guest-components.ts --publish).
  docker run --rm --network none "$tag-rootfs" \
    dpkg-query -W -f='${Package}\t${Version}\n' >"$out/dpkg.tsv.part"
  mv "$out/dpkg.tsv.part" "$out/dpkg.tsv"
  keep_rootfs=''
  if [ -n "${MIRAB_GUEST_KEEP_ROOTFS:-}" ] &&
    LC_ALL=C sort "$MIRAB_GUEST_KEEP_ROOTFS" >"$ctx/dpkg.published" &&
    LC_ALL=C sort "$out/dpkg.tsv" >"$ctx/dpkg.built" &&
    cmp -s "$ctx/dpkg.published" "$ctx/dpkg.built"; then
    keep_rootfs=1
    echo "build-vm-guest: the base's packages are the published base's; rootfs.ext4 not written"
  fi
  if wants rootfs && [ -z "$keep_rootfs" ] && [ ! -s "$out/rootfs.ext4" ]; then
    # >>> recipe: rootfs
    cid=$(docker create "$tag-rootfs")
    # The filesystem goes in on stdin and the image comes out on stdout as a
    # sparse tar (GNU tar -S), so the mostly empty image stays sparse on the host.
    docker export "$cid" | docker run --rm -i "$alpine" sh -euc "
      apk add -q $alpine_e2fsprogs $alpine_tar >&2
      mkdir /r && tar -x -C /r
      printf '127.0.0.1 localhost\n::1 localhost\n' > /r/etc/hosts
      printf 'nameserver 1.1.1.1\n' > /r/etc/resolv.conf
      truncate -s $size /rootfs.ext4.part
      # Fixed UUID, hash seed and filesystem timestamps.
      E2FSPROGS_FAKE_TIME=0 mke2fs -q -t ext4 -L mirab-root -U 6b1d0b9e-3f1a-4c5e-9a57-67696c64766d \\
        -E hash_seed=6b1d0b9e-3f1a-4c5e-9a57-67696c64766d,root_owner=0:0 -d /r -F /rootfs.ext4.part >&2
      tar -cSf - -C / rootfs.ext4.part" | tar -xSf - -C "$out"
    docker rm -f "$cid" >/dev/null
    # <<< recipe: rootfs
    mv "$out/rootfs.ext4.part" "$out/rootfs.ext4"
  fi
  # >>> recipe: layers
  # mksquashfs, in an image of its own so it runs without a network.
  printf 'FROM %s\nRUN apk add --no-cache %s %s\n' "$alpine" "$alpine_squashfs" "$alpine_tar" |
    docker build -q -t "$tag-squashfs" - >/dev/null
  images="$images $tag-squashfs"
  # <<< recipe: layers
  for l in $layers; do
    if wants "$l" && [ ! -s "$out/layers/$l.sqfs" ]; then
      # >>> recipe: layers
      # The stage's /opt/tools/<name>, and nothing else of it, as a squashfs
      # image: root-owned, no timestamps but 0, files in name order, so the
      # same files give the same image. zstd: small to fetch and to keep, and
      # quick to read (a CLI is read whole at its first start).
      docker run --rm --network none "$tag-$l" tar -C "/opt/tools/$l" -cf - . |
        docker run --rm -i --network none "$tag-squashfs" sh -euc '
          mkdir /l && tar -x -C /l
          mksquashfs /l /layer.sqfs -comp zstd -Xcompression-level 19 -b 262144 \
            -all-root -no-xattrs -mkfs-time 0 -all-time 0 -noappend -no-progress -quiet >&2
          cat /layer.sqfs' >"$out/layers/$l.sqfs.part"
      # <<< recipe: layers
      # It is the layer it says it is, and a squashfs image.
      [ "$(head -c 4 "$out/layers/$l.sqfs.part")" = hsqs ] || {
        echo "build-vm-guest: $l.sqfs is not a squashfs image" >&2
        exit 1
      }
      mv "$out/layers/$l.sqfs.part" "$out/layers/$l.sqfs"
    fi
  done
  for i in $images; do docker rmi -f "$i" >/dev/null 2>&1 || true; done
  images=''
fi
ls -l "$out/layers" 2>/dev/null || true
[ ! -e "$out/rootfs.ext4" ] || ls -l "$out/rootfs.ext4"

case "$(docker info --format '{{.Architecture}}')" in
  aarch64) arch=arm64 config=kernel-arm64-vz.config image=arch/arm64/boot/Image file=Image also='' ;;
  x86_64) arch=x86_64 config=kernel-x86_64.config image=arch/x86/boot/bzImage file=bzImage also=vmlinux ;;
  *) arch='' ;;
esac
if wants kernel && [ -n "$arch" ] && { [ ! -s "$out/$file" ] || { [ -n "$also" ] && [ ! -s "$out/$also" ]; }; }; then
  # >>> recipe: kernel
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
  # <<< recipe: kernel
  docker cp "$tag-kernel:/kernel.built.config" "$out/$file.config"
  if [ -n "$also" ]; then
    docker cp "$tag-kernel:/kernel.also" "$out/$also.part"
    mv "$out/$also.part" "$out/$also"
  fi
  docker cp "$tag-kernel:/kernel.out" "$out/$file.part"
  mv "$out/$file.part" "$out/$file"
fi
ls -l "$out"
