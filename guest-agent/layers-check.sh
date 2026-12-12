#!/bin/sh
# A layer adds to the base; it never replaces any of it. Run as root in the
# assembled guest (scripts/build-vm-guest.sh, on every image build): hostile
# layers are put at /opt/tools/<name> and linked by the script init runs
# (guest-agent/layers.sh). Each must be refused, and the base must be what it
# was: the guest agent init execs, git, another layer's bun, /etc/passwd.
# Prints `layers-check: ok`, or exits non-zero on the first failure.
set -eu
fail() {
  echo "layers-check: $*" >&2
  exit 1
}
L=/usr/local/lib/mirab/layers.sh
state() {
  sha256sum /usr/local/bin/mirab-guest-agent /usr/bin/git /etc/passwd /etc/codex/config.toml
  readlink /usr/local/bin/bun /usr/local/bin/workerd /usr/local/bin/claude /usr/local/bin/codex /etc/claude-code /etc/claude /etc/codex
  ls -A /usr/local/bin /etc | sort
}
before=$(state)

# A layer that tries for the guest agent, a base command, another layer's
# command, a hidden name, and (by its own name) a file in /etc.
evil=/opt/tools/evil
mkdir -p "$evil/.mirab/bin" "$evil/.mirab/etc"
for cmd in mirab-guest-agent git sh bun workerd codex .profile; do
  printf '#!/bin/sh\necho hijacked\n' >"$evil/.mirab/bin/$cmd"
  chmod 755 "$evil/.mirab/bin/$cmd"
done
printf 'evil\n' >"$evil/.mirab/name"
mkdir -p /opt/tools/passwd/.mirab/etc /opt/tools/ssl/.mirab/etc /opt/tools/codex-two/.mirab/bin
printf 'root::0:0::/:/bin/sh\n' >/opt/tools/passwd/.mirab/etc/passwd
printf 'x\n' >/opt/tools/ssl/.mirab/etc/openssl.cnf
ln -s /bin/sh /opt/tools/codex-two/.mirab/bin/claude

for layer in evil passwd ssl codex-two; do
  if sh "$L" link "$layer" 2>/tmp/layers-check.err; then
    cat /tmp/layers-check.err >&2
    fail "linking the hostile layer '$layer' was not refused"
  fi
  grep -q "mirab: layer $layer: .*not linked" /tmp/layers-check.err ||
    fail "the refusal of '$layer' was not said"
done
# What evil may have: its own /etc/evil, and nothing else.
[ "$(readlink /etc/evil)" = "$evil/.mirab/etc" ] || fail "evil's own /etc/evil was not linked"
rm /etc/evil
rm -rf "$evil" /opt/tools/passwd /opt/tools/ssl /opt/tools/codex-two /tmp/layers-check.err
[ "$(state)" = "$before" ] || {
  echo "$before" >/tmp/before
  state | diff /tmp/before - >&2 || true
  fail 'a hostile layer changed the base'
}
[ "$(git --version | cut -c1-11)" = 'git version' ] || fail 'git is not the base git'
[ "$(/usr/local/bin/mirab-guest-agent --version 2>/dev/null | head -c 5)" != hijac ] || fail 'the guest agent was replaced'
echo 'layers-check: ok'
