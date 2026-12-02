#!/bin/sh
# The guest image's agent CLIs work as installed: offline, signed out, as the
# runtime user, each makes one real tool call with the flags Ava runs it with
# (avacanada/ava src-tauri/src/subscriptions/mod.rs, `command()`). One script
# for both places that check an image: scripts/build-vm-guest.sh (docker,
# --network none, uid 1000) and the vm-linux e2e (src/task.e2e.test.ts,
# inside a task VM).
#   sh tools-check.sh <codex version> <claude version>
#
# A stand-in model API on 127.0.0.1 (Bun, which the image has) plays the
# model: asked with tools, it calls one, `cat nonce.txt`; given the result,
# it answers "nonce: <what the tool printed>". A fresh nonce in a file only
# the tool can read must come back through each CLI's own tool path: Claude
# Code's Bash tool, and Codex's exec tool run by its code-mode host. No
# account and no secret: the API keys are stand-ins only 127.0.0.1 sees.
# Prints `name=value` lines, and exits non-zero on the first failure.
set -eu
codex_version=$1
claude_version=$2
fail() {
  echo "tools-check: $*" >&2
  exit 1
}
standin_pid=''
work=$(mktemp -d)
trap '[ -z "$standin_pid" ] || kill "$standin_pid" 2>/dev/null || true; rm -rf "$work"' EXIT
export HOME="$work/home"
mkdir -p "$HOME" "$work/w"
cd "$work/w"
nonce="mirab-$(cat /proc/sys/kernel/random/uuid)"
printf '%s\n' "$nonce" >nonce.txt
show() {
  echo "--- $1" >&2
  cat "$1" >&2
}

# Versions. stdout only: Codex warns on stderr that it makes no PATH helpers
# under a temporary HOME, which this one is.
said=$(codex --version 2>"$work/codex-version.err") || {
  show "$work/codex-version.err"
  fail "codex --version failed"
}
echo "codex=$said"
[ "$said" = "codex-cli $codex_version" ] || fail "codex is '$said', expected codex-cli $codex_version"
said=$(claude --version 2>&1) || fail "claude --version: $said"
echo "claude=$said"
[ "$said" = "$claude_version (Claude Code)" ] || fail "claude is '$said', expected $claude_version (Claude Code)"

# Each CLI's own install check: its own build, and no self-update (the image
# turns it off; a version moves only through its lockfile).
claude doctor </dev/null >"$work/claude-doctor" 2>&1 || {
  show "$work/claude-doctor"
  fail 'claude doctor failed'
}
for want in "Running: npm-global ($claude_version)" 'Search: OK (bundled)' \
  'Auto-updates: disabled (set by env: DISABLE_AUTOUPDATER)'; do
  grep -qxF "$want" "$work/claude-doctor" || {
    show "$work/claude-doctor"
    fail "claude doctor does not say '$want'"
  }
done
echo 'claude-doctor=ok'
# Offline, doctor waits out its network probes (about 10 s) and reports them
# failed; only the update setting matters here.
codex doctor --json </dev/null >"$work/codex-doctor" 2>/dev/null || true
grep -q '"check for update on startup": "false"' "$work/codex-doctor" || {
  show "$work/codex-doctor"
  fail 'codex doctor: the startup update check is not off'
}
echo 'codex-doctor=ok (no startup update check)'

cat >"$work/standin.js" <<'JS'
const sse = (events) =>
  new Response(
    events
      .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify({ type: e, ...d })}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
const textOf = (c) =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((b) => (typeof b === 'string' ? b : (b.text ?? textOf(b.content)))).join('')
      : ''
const got = (text) => {
  console.error(`stand-in: tool result ${JSON.stringify(text)}`)
  return `nonce: ${text.trim()}`
}
// Anthropic Messages: one Bash call, then its output.
function messages(body) {
  const last = body.messages?.[body.messages.length - 1]
  const result = Array.isArray(last?.content)
    ? last.content.find((b) => b.type === 'tool_result')
    : undefined
  const call = !result && (body.tools ?? []).some((t) => t.name === 'Bash')
  const input = { command: 'cat nonce.txt', description: 'Read the nonce' }
  const text = result ? got(textOf(result.content)) : 'ok'
  const message = {
    id: 'msg_standin', type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 },
  }
  const stop = call ? 'tool_use' : 'end_turn'
  if (!body.stream) {
    const content = call
      ? [{ type: 'tool_use', id: 'toolu_standin', name: 'Bash', input }]
      : [{ type: 'text', text }]
    return Response.json({ ...message, content, stop_reason: stop })
  }
  return sse([
    ['message_start', { message }],
    ['content_block_start', { index: 0, content_block: call
      ? { type: 'tool_use', id: 'toolu_standin', name: 'Bash', input: {} }
      : { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: call
      ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
      : { type: 'text_delta', text } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ])
}
// OpenAI Responses: one call of Codex's exec tool (JavaScript its code-mode
// host runs), then its output.
function responses(body) {
  const input = Array.isArray(body.input) ? body.input : []
  const out = input.find((i) => i.type === 'custom_tool_call_output' || i.type === 'function_call_output')
  const item = out
    ? { type: 'message', id: 'msg_standin', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: got(textOf(out.output)), annotations: [] }] }
    : { type: 'custom_tool_call', id: 'ctc_standin', status: 'completed', call_id: 'call_standin',
        name: 'exec', input: 'const r = await tools.exec_command({cmd: "cat nonce.txt"}); text(r.output);' }
  const response = {
    id: 'resp_standin', object: 'response', status: 'completed', output: [],
    usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 },
  }
  return sse([
    ['response.created', { response: { ...response, status: 'in_progress' } }],
    ['response.output_item.done', { output_index: 0, item }],
    ['response.completed', { response }],
  ])
}
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    console.error(`stand-in: ${req.method} ${path}`)
    if (path === '/v1/messages') return messages(body)
    if (path === '/v1/responses') return responses(body)
    return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
  },
})
console.log(server.port)
JS
bun "$work/standin.js" >"$work/port" 2>"$work/standin.log" &
standin_pid=$!
i=0
while [ ! -s "$work/port" ]; do
  i=$((i + 1))
  [ $i -le 100 ] || {
    show "$work/standin.log"
    fail 'the stand-in model API did not start'
  }
  sleep 0.1
done
api="http://127.0.0.1:$(cat "$work/port")"
prompt='Run the shell command `cat nonce.txt` and reply with exactly what it printed.'

# Claude Code, Ava's flags. Its Bash tool runs the command.
ANTHROPIC_BASE_URL=$api ANTHROPIC_API_KEY=sk-ant-mirab-tools-check-standin \
  claude -p "$prompt" --output-format stream-json --verbose \
  --tools 'Bash,Read,Edit,Write,Glob,Grep' --allowedTools 'Bash Read Edit Write Glob Grep' \
  --strict-mcp-config --disable-slash-commands --no-session-persistence \
  </dev/null >"$work/claude.out" 2>&1 || {
  show "$work/claude.out"
  fail 'claude -p failed'
}
grep '"type":"result"' "$work/claude.out" | grep '"is_error":false' | grep -qF "nonce: $nonce" || {
  show "$work/claude.out"
  show "$work/standin.log"
  fail "claude's Bash tool did not return the nonce"
}
echo "claude-tool-call=ok (Bash: cat nonce.txt -> $nonce)"

# Codex, Ava's flags. Its exec tool runs in the code-mode host.
OPENAI_API_KEY=sk-mirab-tools-check-standin codex exec --json --skip-git-repo-check \
  --ephemeral --ignore-user-config --ignore-rules \
  --disable plugins --disable apps --disable multi_agent \
  -c 'mcp_servers={}' -c 'web_search="disabled"' \
  -c "model_providers.standin={name=\"standin\",base_url=\"$api/v1\",wire_api=\"responses\",env_key=\"OPENAI_API_KEY\"}" \
  -c 'model_provider="standin"' \
  --dangerously-bypass-approvals-and-sandbox -C "$work/w" -- "$prompt" \
  </dev/null >"$work/codex.out" 2>&1 || {
  show "$work/codex.out"
  fail 'codex exec failed'
}
if grep -q 'failed to spawn code-mode host' "$work/codex.out"; then
  show "$work/codex.out"
  fail 'codex could not start its code-mode host'
fi
grep '"type":"command_execution"' "$work/codex.out" | grep '"exit_code":0' | grep -qF "$nonce" &&
  grep '"type":"agent_message"' "$work/codex.out" | grep -qF "$nonce" || {
  show "$work/codex.out"
  show "$work/standin.log"
  fail "codex's exec tool did not return the nonce"
}
echo "codex-tool-call=ok (exec via code-mode host: cat nonce.txt -> $nonce)"
echo 'tools-check: ok'
