#!/bin/sh
# mirab-guest's tool layers (APS 29 §1-2). The base image holds no agent CLI
# and no Bun: each is a read-only squashfs image the host attaches as its own
# virtio disk, read-only (src/isolation/vz.ts, firecracker.ts). In the base
# at /usr/local/lib/mirab/layers.sh:
#   layers.sh mount            init-mirab.sh, at boot: every such disk goes to
#                              /opt/tools/<name>, then `link`
#   layers.sh link <name>...   put the layer at /opt/tools/<name> on PATH and
#                              its settings in /etc (guest-agent/layers.Dockerfile
#                              runs this too, so the image build checks the same
#                              links a VM gets)
#
# A layer describes itself, so the base knows no tool by name:
#   .mirab/name        its name: where it mounts, /opt/tools/<name>
#   .mirab/bin/<cmd>   linked as /usr/local/bin/<cmd>
#   .mirab/etc/<path>  linked as /etc/<path> (each CLI's "no self-update" setting)
#
# A layer is never written: the disk is read-only on the host, squashfs has no
# write path, and what a program writes under /opt/tools/<name> goes to an
# overlay whose upper is a tmpfs in /run, gone with the VM.
set -u
TOOLS=/opt/tools
RUN=/run/mirab

valid_name() {
  case $1 in
    '' | *[!a-z0-9-]*) return 1 ;;
  esac
}

link_layer() {
  root=$TOOLS/$1
  if [ -d "$root/.mirab/bin" ]; then
    for f in "$root"/.mirab/bin/*; do
      [ -e "$f" ] || [ -L "$f" ] || continue
      ln -sfn "$f" "/usr/local/bin/${f##*/}"
    done
  fi
  if [ -d "$root/.mirab/etc" ]; then
    (cd "$root/.mirab/etc" && find . -type f) | while IFS= read -r f; do
      f=${f#./}
      mkdir -p "/etc/$(dirname "$f")"
      ln -sfn "$root/.mirab/etc/$f" "/etc/$f"
    done
  fi
}

# Every virtio disk but the root that holds a squashfs with a layer name. The
# disks say what they are; their order and count are the host's business.
# Each one's device is listed in $RUN/layer-devices (init-mirab.sh must not
# take one for the work drive).
mount_layers() {
  mkdir -p "$RUN/layers" "$RUN/upper" "$TOOLS"
  : >"$RUN/layer-devices"
  for sys in /sys/block/vd*; do
    dev=/dev/${sys##*/}
    [ "$dev" != /dev/vda ] && [ -b "$dev" ] || continue
    at=$RUN/layers/${dev##*/}
    mkdir -p "$at"
    mount -t squashfs -o ro,nodev "$dev" "$at" 2>/dev/null || {
      rmdir "$at"
      continue
    }
    echo "$dev" >>"$RUN/layer-devices"
    name=$(cat "$at/.mirab/name" 2>/dev/null || true)
    if ! valid_name "$name" || [ -e "$RUN/upper/$name" ]; then
      echo "mirab: $dev is not a tool layer (name '$name'); ignored"
      umount "$at"
      continue
    fi
    mkdir -p "$TOOLS/$name" "$RUN/upper/$name/upper" "$RUN/upper/$name/work"
    mount -t overlay overlay \
      -o "lowerdir=$at,upperdir=$RUN/upper/$name/upper,workdir=$RUN/upper/$name/work" \
      "$TOOLS/$name" 2>/dev/null || {
      # A kernel without overlayfs: the layer itself, read-only.
      echo "mirab: no overlay for $name; mounted read-only"
      mount --bind "$at" "$TOOLS/$name"
    }
    link_layer "$name"
  done
}

case ${1:-} in
  mount) mount_layers ;;
  link)
    shift
    for name in "$@"; do
      valid_name "$name" && [ -d "$TOOLS/$name" ] || {
        echo "layers.sh: no layer $name" >&2
        exit 1
      }
      link_layer "$name"
    done
    ;;
  *)
    echo 'usage: layers.sh mount | link <name>...' >&2
    exit 2
    ;;
esac
