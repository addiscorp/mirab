#!/bin/sh
/bin/mount -t tmpfs tmpfs /tmp
/bin/mount -t tmpfs tmpfs /run
/bin/mount -t devtmpfs none /dev
# A bare devtmpfs has only device nodes. The links and /dev/shm that udev or
# an initramfs make on a stock system: bash process substitution opens
# /dev/fd/N, and Chromium and POSIX shared memory need a writable /dev/shm.
/bin/ln -sfn /proc/self/fd /dev/fd
/bin/ln -sf /proc/self/fd/0 /dev/stdin
/bin/ln -sf /proc/self/fd/1 /dev/stdout
/bin/ln -sf /proc/self/fd/2 /dev/stderr
/bin/mkdir -p /dev/shm
/bin/mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /dev/shm
/bin/mkdir -p /dev/pts
/bin/mount -t devpts devpts /dev/pts
/bin/mount -t proc proc /proc
/bin/mount -t sysfs sysfs /sys
/bin/mount -t tmpfs tmpfs /root
/bin/mount -t tmpfs tmpfs /artifacts
for kv in $(cat /proc/cmdline); do
  case $kv in
    mirab.ip=*) ip=${kv#mirab.ip=} ;;
    mirab.gw=*) gw=${kv#mirab.gw=} ;;
    mirab.dns=*) dns=${kv#mirab.dns=} ;;
    mirab.net=*) net=${kv#mirab.net=} ;;
    mirab.time=*) now=${kv#mirab.time=} ;;
  esac
done
# vz has no clock source the guest trusts at boot; the host passes its time.
[ -n "${now:-}" ] && /bin/date -s "@$now" >/dev/null
# The tool layers (APS 29): every extra disk that is one goes to
# /opt/tools/<name>, read-only under a tmpfs overlay, and onto PATH.
/bin/sh /usr/local/lib/mirab/layers.sh mount
# Firecracker: the per-job ext4 drive, known by the label the host gives it
# (`mirab-work`), never by where it sits or by what else failed to mount.
# vz: a virtio-fs share of a per-VM clone, also tried when the drive is there
# and won't mount.
work=$(/sbin/blkid -L mirab-work 2>/dev/null || true)
if [ -n "$work" ] && /bin/mount "$work" /workspace; then
  :
else
  [ -z "$work" ] || echo "mirab: ERROR: the work drive $work did not mount"
  /bin/mount -t virtiofs workspace /workspace 2>/dev/null || echo "mirab: no workspace"
fi
# Optional persistent read-write state share (e.g. SQLite Durable Objects):
# mounted directly at /state when the host attaches virtio-fs tag `state`.
/bin/mkdir -p /state
/bin/mount -t virtiofs state /state 2>/dev/null || true
/bin/ip link set lo up
if [ -e /sys/class/net/eth0 ]; then
  /bin/ip link set eth0 up
  if [ -n "${ip:-}" ]; then
    /bin/ip addr add "$ip" dev eth0
    /bin/ip route add default via "$gw"
    echo "nameserver ${dns:-1.1.1.1}" > /run/resolv.conf
    /bin/mount --bind /run/resolv.conf /etc/resolv.conf
  elif [ "${net:-}" = dhcp ]; then
    # vz NAT hands out addresses over DHCP.
    printf '%s\n' '#!/bin/sh' \
      'case $1 in bound|renew) ;; *) exit 0 ;; esac' \
      '/bin/ip addr add "$ip/${mask:-24}" dev "$interface"' \
      'set -- $router; /bin/ip route add default via "$1"' \
      'set -- $dns; echo "nameserver ${1:-1.1.1.1}" > /run/resolv.conf' > /run/udhcpc.sh
    chmod 700 /run/udhcpc.sh
    /bin/busybox udhcpc -i eth0 -q -n -t 5 -T 1 -s /run/udhcpc.sh >/dev/null 2>&1
    /bin/mount --bind /run/resolv.conf /etc/resolv.conf 2>/dev/null
  fi
fi
# The way out: 127.0.0.1:8790 goes to the station over vsock (HTTPS_PROXY and
# the model route point there). Without a station listening, it simply fails.
/usr/local/bin/mirab-guest-agent --forward 8790:9101 &
exec /usr/local/bin/mirab-guest-agent --vsock 9002
