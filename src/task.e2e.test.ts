// A contained task in a real VM: only its workspace's files are there, the
// station refuses what the task didn't name, and a stop from the host ends
// everything running in the guest. Needs a VM guest image described in
// $TEST_VM_CONFIG_DIR (docs/VM.md). Nothing here reaches a model.
import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { getComponent, loadGuestComponents } from '../scripts/guest-components'
import { startTask, type TaskRequest } from './task'

const configDir = process.env.TEST_VM_CONFIG_DIR

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(!configDir)('a contained task in a VM, live', () => {
  test('only the workspace is in the VM, an unlisted host is refused and recorded, and changes come back', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'task-vm-'))
    const workspace = join(base, 'w')
    await mkdir(workspace)
    await writeFile(join(workspace, 'named.txt'), 'the named file\n')
    // Beside the workspace on the host: never named, so never in the VM.
    await writeFile(join(base, 'unnamed.txt'), 'not for the task\n')
    const output: string[] = []
    const requests: TaskRequest[] = []
    try {
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'sh',
          args: [
            '-c',
            [
              'echo "named: $(cat named.txt)"',
              `echo "unnamed: $(cat ${join(base, 'unnamed.txt')} 2>&1)"`,
              'echo "found: $(find / -xdev -name unnamed.txt 2>/dev/null | wc -l)"',
              'echo "nics: $(ls /sys/class/net | grep -v lo | wc -l)"',
              'curl -sS -m 15 -o /dev/null https://example.com; echo "curl: $?"',
              'curl -sS -m 15 --noproxy "*" -o /dev/null https://example.com; echo "direct: $?"',
              'echo added >> named.txt',
            ].join('; '),
          ],
          workspace,
          domains: [],
          timeoutMs: 120_000,
          maxOutputBytes: 1024 * 1024,
          maxSyncBytes: 1024 * 1024,
        },
        onOutput: (l) => output.push(l),
        onRequest: (r) => requests.push(r),
      })
      const end = await task.done
      const said = output.join('\n')
      expect(end.reason).toBe('exited')
      expect(said).toContain('named: the named file')
      expect(said).toContain('No such file')
      expect(said).toContain('found: 0')
      // No network device at all: the station is the only way out.
      expect(said).toContain('nics: 0')
      // Through the station: refused (curl's 56 is a proxy's refusal).
      expect(said).toContain('curl: 56')
      // Around it: nowhere to go.
      expect(said).not.toContain('direct: 0')
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        kind: 'connect',
        target: 'example.com',
        allowed: false,
      })
      expect(end.sync?.written).toEqual(['named.txt'])
      expect(await readFile(join(workspace, 'named.txt'), 'utf8')).toBe(
        'the named file\nadded\n',
      )
      expect(task.pid && alive(task.pid)).toBeFalsy()
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, 180_000)

  test('a stop from the host ends a long command in the guest', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'task-vm-'))
    const workspace = join(base, 'w')
    await mkdir(workspace)
    const requests: TaskRequest[] = []
    const output: string[] = []
    try {
      // A long command that leaves a mark on the host every second: each
      // curl is a request the station records. A child in the background
      // does the same, so a stop that only ended the first process would
      // show.
      const beat =
        'while true; do curl -s -m 2 -o /dev/null https://beat.example.com; sleep 1; done'
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'sh',
          args: ['-c', `(${beat}) & echo started; ${beat}`],
          workspace,
          domains: [],
          timeoutMs: 600_000,
          maxOutputBytes: 1024 * 1024,
          maxSyncBytes: 0,
        },
        onOutput: (l) => output.push(l),
        onRequest: (r) => requests.push(r),
      })
      const pid = task.pid!
      expect(alive(pid)).toBe(true)
      // Event-driven: wait for the fourth recorded beat, not for a clock.
      const until = Date.now() + 60_000
      while (requests.length < 4 && Date.now() < until)
        await new Promise((r) => setTimeout(r, 100))
      expect(requests.length).toBeGreaterThanOrEqual(4)
      await task.stop()
      expect(await task.done).toEqual({ reason: 'stopped' })
      expect(alive(pid)).toBe(false)
      const atStop = requests.length
      // Three more seconds: a guest still running would have beaten again.
      await new Promise((r) => setTimeout(r, 3000))
      expect(requests.length).toBe(atStop)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, 180_000)

  test('the agent CLIs in the image work as installed: their pinned versions, their own install checks, and one real tool call each (Codex through its code-mode host)', async () => {
    // guest-agent/tools-check.sh, the same check build-vm-guest.sh runs on the
    // image, here inside a task VM with no network.
    const inv = loadGuestComponents()
    const codex = getComponent(inv, 'codex').version
    const claude = getComponent(inv, 'claude').version
    const check = await readFile(resolve('guest-agent/tools-check.sh'), 'utf8')
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'task-vm-'))
    const workspace = join(base, 'w')
    await mkdir(workspace)
    const output: string[] = []
    try {
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'sh',
          args: ['-c', check, 'tools-check', codex, claude],
          workspace,
          domains: [],
          timeoutMs: 180_000,
          maxOutputBytes: 1024 * 1024,
          maxSyncBytes: 0,
        },
        onOutput: (l) => output.push(l),
        onRequest: () => {},
      })
      const end = await task.done
      const said = output.join('\n')
      expect(end).toMatchObject({ reason: 'exited', code: 0 })
      expect(said).toContain(`codex=codex-cli ${codex}`)
      expect(said).toContain(`claude=${claude} (Claude Code)`)
      expect(said).toContain('claude-doctor=ok')
      expect(said).toContain('codex-doctor=ok (no startup update check)')
      // One real tool call each, against the script's offline stand-in model:
      // Claude Code's Bash tool, and Codex's exec tool in its code-mode host.
      expect(said).toMatch(
        /claude-tool-call=ok \(Bash: cat nonce\.txt -> mirab-[0-9a-f-]{36}\)/,
      )
      expect(said).toMatch(
        /codex-tool-call=ok \(exec via code-mode host: cat nonce\.txt -> mirab-[0-9a-f-]{36}\)/,
      )
      expect(said).toContain('tools-check: ok')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, 240_000)

  test('claude -p as a task: the station adds the token, the command it ran is in its output, and what it tried beyond the route is refused', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'task-vm-'))
    const workspace = join(base, 'w')
    await mkdir(workspace)
    await writeFile(join(workspace, 'named.txt'), 'the named file\n')
    const harar = join(base, 'h.sock')
    const hararServer = createServer((conn) => {
      conn.on('data', () => {})
      conn.on('end', () =>
        conn.end(JSON.stringify({ ok: true, value: 'sk-ant-oat01-standin' })),
      )
    })
    await new Promise<void>((r) => hararServer.listen(harar, r))
    const sse = (events: [string, unknown][]) =>
      events
        .map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)
        .join('')
    const auths: (string | null)[] = []
    // A stand-in model: first it asks for one shell command, then it answers.
    const api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        auths.push(request.headers.get('authorization'))
        const body = (await request.json()) as { model: string }
        const first = auths.length === 1
        const message = {
          id: `msg_${auths.length}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }
        const block = first
          ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }
          : { type: 'text', text: '' }
        const delta = first
          ? {
              type: 'input_json_delta',
              partial_json: JSON.stringify({
                command:
                  'curl -sS -m 5 -o /dev/null https://example.com; echo curl=$?',
              }),
            }
          : { type: 'text_delta', text: 'A stand-in summary.' }
        return new Response(
          sse([
            ['message_start', { type: 'message_start', message }],
            [
              'content_block_start',
              { type: 'content_block_start', index: 0, content_block: block },
            ],
            [
              'content_block_delta',
              { type: 'content_block_delta', index: 0, delta },
            ],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            [
              'message_delta',
              {
                type: 'message_delta',
                delta: { stop_reason: first ? 'tool_use' : 'end_turn' },
                usage: { output_tokens: 3 },
              },
            ],
            ['message_stop', { type: 'message_stop' }],
          ]),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const output: string[] = []
    const requests: TaskRequest[] = []
    try {
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'claude',
          args: [
            '-p',
            'Summarise named.txt',
            '--output-format',
            'stream-json',
            '--verbose',
            '--allowedTools',
            'Bash Read Edit Write Glob Grep',
          ],
          workspace,
          domains: [],
          route: 'claude',
          timeoutMs: 150_000,
          maxOutputBytes: 8 * 1024 * 1024,
          maxSyncBytes: 1024 * 1024,
        },
        station: {
          harar: { socket: harar },
          models: { claude: { token: 'personal/claude/OAUTH_TOKEN' } },
        },
        upstream: api.url.origin,
        onOutput: (l) => output.push(l),
        onRequest: (r) => requests.push(r),
      })
      const end = await task.done
      expect(end).toMatchObject({ reason: 'exited', code: 0 })
      const said = output.join('\n')
      // The command the CLI ran, and what came of it, are in its own stream.
      expect(said).toContain('"name":"Bash"')
      expect(said).toContain('curl=56')
      expect(said).toContain('A stand-in summary.')
      expect(said).not.toContain('sk-ant')
      expect(auths.length).toBeGreaterThanOrEqual(2)
      for (const a of auths) expect(a).toBe('Bearer sk-ant-oat01-standin')
      expect(requests.filter((r) => r.allowed).map((r) => r.target)).toEqual(
        auths.map(() => 'claude/v1/messages'),
      )
      expect(requests.filter((r) => !r.allowed)).toMatchObject([
        { kind: 'connect', target: 'example.com' },
      ])
    } finally {
      api.stop(true)
      hararServer.close()
      await rm(base, { recursive: true, force: true })
    }
  }, 240_000)
})
