// Each agent CLI in the guest image does one real task, end to end: signed in
// with a test account, in a task VM, it runs a shell command through its own
// tool machinery (Codex: its code-mode host) and reports what it printed.
// Needs a guest image ($TEST_VM_CONFIG_DIR, docs/VM.md) and the test
// account's credentials; .github/workflows/tools-live.yml provides them:
//   MIRAB_TOOLS_TEST_CLAUDE_TOKEN  a Claude Code OAuth token; the station adds
//                                  it on the way out (never in the VM)
//   MIRAB_TOOLS_TEST_CODEX_AUTH    a Codex auth.json (ChatGPT sign-in), written
//                                  into the VM as the task's own sign-in
// Skipped without them. Nothing here prints a credential: the task scrubs a
// secret file's bytes from its output, and the token never enters the VM.
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { startTask, type TaskRequest } from './task'

const configDir = process.env.TEST_VM_CONFIG_DIR
const claudeToken = process.env.MIRAB_TOOLS_TEST_CLAUDE_TOKEN
const codexAuth = process.env.MIRAB_TOOLS_TEST_CODEX_AUTH

/** A workspace with one file holding a fresh nonce the model can only learn
 *  by running a command. */
async function workspaceWithNonce() {
  await mkdir(resolve('.tmp'), { recursive: true })
  const base = await mkdtemp(join(resolve('.tmp'), 'tools-live-'))
  const workspace = join(base, 'w')
  await mkdir(workspace)
  const nonce = `mirab-${randomUUID()}`
  await writeFile(join(workspace, 'nonce.txt'), `${nonce}\n`)
  return { base, workspace, nonce }
}

const PROMPT =
  'Run the shell command `cat nonce.txt` and reply with exactly what it printed, nothing else.'

describe.skipIf(!configDir || !claudeToken)('Claude Code, live', () => {
  test('claude -p runs a shell command through its Bash tool and reports its output', async () => {
    const { base, workspace, nonce } = await workspaceWithNonce()
    // harar, standing in: it hands the station the test account's token.
    const harar = join(base, 'h.sock')
    const hararServer = createServer((conn) => {
      conn.on('data', () => {})
      conn.on('end', () =>
        conn.end(JSON.stringify({ ok: true, value: claudeToken })),
      )
    })
    await new Promise<void>((r) => hararServer.listen(harar, r))
    const output: string[] = []
    const requests: TaskRequest[] = []
    try {
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'claude',
          args: [
            '-p',
            PROMPT,
            '--output-format',
            'stream-json',
            '--verbose',
            '--allowedTools',
            'Bash',
          ],
          workspace,
          domains: [],
          route: 'claude',
          timeoutMs: 240_000,
          maxOutputBytes: 8 * 1024 * 1024,
          maxSyncBytes: 0,
        },
        station: {
          harar: { socket: harar },
          models: { claude: { token: 'test/claude/OAUTH_TOKEN' } },
        },
        onOutput: (l) => output.push(l),
        onRequest: (r) => requests.push(r),
      })
      const end = await task.done
      const said = output.join('\n')
      expect(end).toMatchObject({ reason: 'exited', code: 0 })
      expect(said).toContain('"name":"Bash"')
      expect(said).toContain(nonce)
      expect(requests.some((r) => r.allowed)).toBe(true)
    } finally {
      hararServer.close()
      await rm(base, { recursive: true, force: true })
    }
  }, 300_000)
})

describe.skipIf(!configDir || !codexAuth)('Codex, live', () => {
  test('codex exec runs a shell command through its code-mode host and reports its output', async () => {
    const { base, workspace, nonce } = await workspaceWithNonce()
    const output: string[] = []
    const requests: TaskRequest[] = []
    try {
      const task = await startTask({
        configDir: configDir!,
        spec: {
          program: 'codex',
          args: ['exec', '--skip-git-repo-check', PROMPT],
          workspace,
          // ChatGPT sign-in: the Codex backend and its token refresh.
          domains: ['chatgpt.com', 'auth.openai.com'],
          secretFiles: [
            { path: '/root/.codex/auth.json', content: codexAuth! },
          ],
          timeoutMs: 240_000,
          maxOutputBytes: 8 * 1024 * 1024,
          maxSyncBytes: 0,
        },
        onOutput: (l) => output.push(l),
        onRequest: (r) => requests.push(r),
      })
      const end = await task.done
      const said = output.join('\n')
      if (end.reason !== 'exited' || !said.includes(nonce)) {
        // What the station refused, to widen `domains` from.
        console.error(requests.filter((r) => !r.allowed))
      }
      expect(end).toMatchObject({ reason: 'exited', code: 0 })
      expect(said).not.toContain('failed to spawn code-mode host')
      expect(said).toContain(nonce)
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, 300_000)
})
