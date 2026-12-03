#!/bin/sh
# mirab-guest's tool layers (APS 29 §1-2). The base image holds no agent CLI
# and no Bun: each is a read-only squashfs image the host attaches as its own
# virtio disk, read-only (src/isolation/vz.ts, firecracker.ts). In the base
# at /usr/local/lib/mirab/layers.sh:
#   layers.sh mount            init-mirab.sh, at boot: every such disk goes to
#                              /opt/tools/<name>, then `link`. A layer that
#                              can't be mounted or linked is said on the
#                              console and left out; boot goes on
#   layers.sh link <name>...   put the layer at /opt/tools/<name> on PATH and
#                              its settings in /etc; exits 1 when anything
#                              was refused (guest-agent/layers.Dockerfile runs
#                              this too, so the image build checks the same
#                              links a VM gets)
#   layers.sh --root <dir> …   the same under <dir> (tests)
#
# A layer describes itself, so the base knows no tool by name:
#   .mirab/name        its name: where it mounts, /opt/tools/<name>
#   .mirab/bin/<cmd>   linked as /usr/local/bin/<cmd>
#   .mirab/etc/        linked as /etc/<name> (the CLI's "no self-update" setting)
#
# A layer adds; it never replaces. A command is linked only when no command
# of that name exists anywhere on the base's PATH (so never the guest agent,
# never git or sh, never another layer's), and its settings only as
# /etc/<its own name>, and only when the base has no such path. Anything
# else is refused and said.
#
# A layer is never written: the disk is read-only on the host, squashfs has no
# write path, and what a program writes under /opt/tools/<name> goes to an
# overlay whose upper is a tmpfs in /run, gone with the VM.
set -u
ROOT=''
if [ "${1:-}" = --root ]; then
  ROOT=$2
  shift 2
fi
TOOLS=$ROOT/opt/tools
RUN=$ROOT/run/mirab
# Where the base's commands are: a layer's command may shadow none of them.
PATH_DIRS='/usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin'
refused=0

valid_name() {
  case $1 in
    '' | *[!a-z0-9-]*) return 1 ;;
  esac
}

refuse() {
  echo "mirab: layer $1: $2; not linked" >&2
  refused=1
}

link_layer() {
  name=$1
  root=$TOOLS/$name
  if [ -d "$root/.mirab/bin" ]; then
    for f in "$root"/.mirab/bin/* "$root"/.mirab/bin/.[!.]*; do
      [ -e "$f" ] || [ -L "$f" ] || continue
      cmd=${f##*/}
      case $cmd in
        .* | *[!A-Za-z0-9._-]*)
          refuse "$name" "'$cmd' is not a command name"
          continue
          ;;
        mirab-guest-agent)
          refuse "$name" "a layer can't supply the guest agent"
          continue
          ;;
      esac
      taken=''
      for d in $PATH_DIRS; do
        t=$ROOT$d/$cmd
        if [ -e "$t" ] || [ -L "$t" ]; then
          # Its own link from an earlier run is fine; anything else is the
          # base's, or another layer's.
          [ -L "$t" ] && [ "$(readlink "$t")" = "$f" ] && continue
          taken=$d/$cmd
          break
        fi
      done
      if [ -n "$taken" ]; then
        refuse "$name" "the command '$cmd' is already $taken"
        continue
      fi
      [ -L "$ROOT/usr/local/bin/$cmd" ] || ln -s "$f" "$ROOT/usr/local/bin/$cmd"
    done
  fi
  if [ -d "$root/.mirab/etc" ]; then
    t=$ROOT/etc/$name
    if [ -L "$t" ] && [ "$(readlink "$t")" = "$root/.mirab/etc" ]; then
      :
    elif [ -e "$t" ] || [ -L "$t" ]; then
      refuse "$name" "/etc/$name is the base's"
    else
      ln -s "$root/.mirab/etc" "$t"
    fi
  fi
}

# Every virtio disk but the root that starts with squashfs's magic is a tool
# layer; nothing else is tried as one, and a layer is never anything else
# (init-mirab.sh finds the work drive by its label). Each mounted layer's
# name goes to $RUN/mounted, which the host reads after boot: a layer it
# attached that isn't there fails the VM start.
mount_layers() {
  mkdir -p "$RUN/layers" "$RUN/upper" "$TOOLS"
  : >"$RUN/mounted"
  for sys in /sys/block/vd*; do
    dev=/dev/${sys##*/}
    [ "$dev" != /dev/vda ] && [ -b "$dev" ] || continue
    [ "$(dd if="$dev" bs=4 count=1 2>/dev/null)" = hsqs ] || continue
    at=$RUN/layers/${dev##*/}
    mkdir -p "$at"
    mount -t squashfs -o ro,nodev "$dev" "$at" 2>/dev/null || {
      echo "mirab: ERROR: $dev is a tool layer and did not mount (a kernel without squashfs or zstd, or a damaged image): its tool is missing" >&2
      rmdir "$at"
      continue
    }
    name=$(cat "$at/.mirab/name" 2>/dev/null || true)
    if ! valid_name "$name" || [ -e "$RUN/upper/$name" ]; then
      echo "mirab: ERROR: the tool layer on $dev has no name of its own ('$name'): ignored" >&2
      umount "$at"
      continue
    fi
    mkdir -p "$TOOLS/$name" "$RUN/upper/$name/upper" "$RUN/upper/$name/work"
    mount -t overlay overlay \
      -o "lowerdir=$at,upperdir=$RUN/upper/$name/upper,workdir=$RUN/upper/$name/work" \
      "$TOOLS/$name" 2>/dev/null || {
      # A kernel without overlayfs: the layer itself, read-only.
      echo "mirab: no overlay for $name; mounted read-only" >&2
      mount --bind "$at" "$TOOLS/$name"
    }
    link_layer "$name"
    echo "$name" >>"$RUN/mounted"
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
    exit "$refused"
    ;;
  *)
    echo 'usage: layers.sh [--root <dir>] mount | link <name>...' >&2
    exit 2
    ;;
esac
