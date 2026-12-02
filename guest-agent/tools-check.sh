#!/bin/sh
# The guest image's agent CLIs work as installed, offline and signed out:
# each says its pinned version, runs its own install check, and Codex starts
# the code-mode host it runs every tool call through. One script for both
# places that check an image: scripts/build-vm-guest.sh (docker, no network)
# and the vm-linux e2e (src/task.e2e.test.ts, inside a task VM).
#   sh tools-check.sh <codex version> <claude version>
# Prints one `name=value` line per finding and exits non-zero on the first
# failure. Needs no credentials: Codex gets a stand-in API key it never gets
# to use (there is no network), only so `codex exec` gets as far as opening
# its session.
set -eu
codex_version=$1
claude_version=$2
fail() {
  echo "tools-check: $*" >&2
  exit 1
}
codex_pid=''
host_pid=''
work=$(mktemp -d)
stop() {
  for p in $codex_pid $host_pid; do kill "$p" 2>/dev/null || true; done
}
trap 'stop; rm -rf "$work"' EXIT
export HOME="$work/home"
mkdir -p "$HOME" "$work/w"
cd "$work/w"

# stdout only: Codex warns on stderr that it makes no PATH helpers under a
# temporary HOME, which this one is.
said=$(codex --version 2>"$work/codex-version.err") || {
  cat "$work/codex-version.err" >&2
  fail "codex --version failed"
}
echo "codex=$said"
[ "$said" = "codex-cli $codex_version" ] || fail "codex is '$said', expected codex-cli $codex_version"
said=$(claude --version 2>&1) || fail "claude --version: $said"
echo "claude=$said"
[ "$said" = "$claude_version (Claude Code)" ] || fail "claude is '$said', expected $claude_version (Claude Code)"

# Claude Code's own install check. Offline it can't reach the API (reported,
# not a failure); what it must find is its own native build and its search.
claude doctor </dev/null >"$work/claude-doctor" 2>&1 || {
  cat "$work/claude-doctor" >&2
  fail 'claude doctor failed'
}
grep -qx "Running: npm-global ($claude_version)" "$work/claude-doctor" || {
  cat "$work/claude-doctor" >&2
  fail "claude doctor does not report the npm install of $claude_version"
}
grep -qx 'Search: OK (bundled)' "$work/claude-doctor" || fail 'claude doctor: no bundled search'
path=$(sed -n 's/^Path: //p' "$work/claude-doctor")
echo "claude-doctor=ok $path"

# Codex looks for codex-code-mode-host itself and starts it when a session
# opens (prewarm). Watch for the process it starts, with the path it chose;
# when it can't find one it says so ("failed to spawn code-mode host").
OPENAI_API_KEY=sk-mirab-tools-check-offline codex exec --skip-git-repo-check \
  --enable code_mode_prewarm 'mirab tools check' >"$work/codex-exec" 2>&1 &
codex_pid=$!
host=''
i=0
while [ $i -lt 60 ]; do
  found=$(ps -eo pid=,args= | awk '$3 == "--listen" && $2 ~ /\/codex-code-mode-host$/ { print $1, $2; exit }')
  if [ -n "$found" ]; then
    host_pid=${found%% *}
    host=${found#* }
    break
  fi
  if grep -q 'failed to spawn code-mode host' "$work/codex-exec"; then
    grep 'code-mode host' "$work/codex-exec" >&2
    fail 'codex could not start its code-mode host'
  fi
  kill -0 "$codex_pid" 2>/dev/null || {
    cat "$work/codex-exec" >&2
    fail 'codex exec ended before starting its code-mode host'
  }
  i=$((i + 1))
  sleep 0.5
done
[ -n "$host" ] || {
  cat "$work/codex-exec" >&2
  fail 'codex did not start its code-mode host within 30s'
}
stop
echo "codex-code-mode-host=$host"
help=$("$host" --help 2>&1 | head -n 1) || fail "$host --help failed"
echo "codex-code-mode-host-help=$help"
case "$help" in "Usage: codex-code-mode-host"*) ;; *) fail "$host --help says '$help'" ;; esac
echo 'tools-check: ok'
