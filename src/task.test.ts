// A contained task, against the real station (rixse's gateway) and a
// stand-in VM: what the guest may reach, what is recorded outside it, and
// how it ends. The VM itself is covered by task.e2e.test.ts.
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { connect, createServer, type Server } from 'node:net'
import { join, resolve } from 'node:path'
import type { Entry, ExecOptions, Isolation } from './isolation/session'
import { GUEST_PROXY } from './station/gateway'
import {
  requestFromAudit,
  scrub,
  secretValues,
  startTask,
  taskProblem,
  type TaskRequest,
  type TaskSpec,
} from './task'

const cleanup: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function folder() {
  await mkdir(resolve('.tmp'), { recursive: true })
  const base = await mkdtemp(join(resolve('.tmp'), 'tk-'))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'w')
  await mkdir(workspace)
  await writeFile(join(workspace, 'notes.md'), 'one\n')
  return { base, workspace }
}

const spec = (workspace: string, more: Partial<TaskSpec> = {}): TaskSpec => ({
  program: 'claude',
  args: ['-p', 'hello'],
  workspace,
  domains: [],
  timeoutMs: 60_000,
  maxOutputBytes: 1024 * 1024,
  maxSyncBytes: 1024 * 1024,
  ...more,
})

/** One request from "inside the VM": bytes written to the station's socket
 *  for this VM, and everything it answered. */
function fromGuest(socketPath: string, bytes: string): Promise<string> {
  return new Promise((done, fail) => {
    const s = connect(socketPath)
    let answer = ''
    s.on('connect', () => s.write(bytes))
    s.on('data', (d) => (answer += d))
    s.on('error', fail)
    s.on('close', () => done(answer))
  })
}

interface Fake {
  iso: Isolation
  closed: () => boolean
  /** What `exec` was asked to run. */
  ran: { argv: string[]; options: ExecOptions }[]
}

/** A VM stand-in: `guest` is what the program "does", with the station's
 *  socket for this VM in hand. `after` is the guest's /workspace at the end. */
function fakeVm(
  base: string,
  guest: (o: { station: string; options: ExecOptions }) => Promise<number>,
  after: Record<string, string> = { 'notes.md': 'one\n' },
): Fake {
  let closed = false
  let server: Server | undefined
  const station = join(base, 'e.sock')
  const ran: Fake['ran'] = []
  const entries = (): Entry[] =>
    Object.entries(after).map(([p, text]) => ({
      p,
      k: 'f',
      m: 0o644,
      s: Buffer.byteLength(text),
      h: createHash('sha256').update(text).digest('hex'),
    }))
  const iso: Isolation = {
    level: 'vm',
    backend: 'fake',
    label: 'fake',
    guestPath: (p) => p,
    put: async () => {},
    exec: async (argv, options) => {
      ran.push({ argv, options })
      return guest({ station, options })
    },
    files: {
      list: async () => entries(),
      read: async (path) =>
        Buffer.from(after[path.replace('/workspace/', '')] ?? ''),
    },
    onGuestConnect: async (_port, serve) => {
      server = await serve(station)
    },
    close: async () => {
      closed = true
      server?.close()
    },
  }
  return { iso, closed: () => closed, ran }
}

async function run(
  fake: Fake,
  base: string,
  s: TaskSpec,
  more: Partial<Parameters<typeof startTask>[0]> = {},
) {
  const output: string[] = []
  const requests: TaskRequest[] = []
  const task = await startTask({
    configDir: join(base, 'cfg'),
    spec: s,
    onOutput: (l) => output.push(l),
    onRequest: (r) => requests.push(r),
    boot: async () => fake.iso,
    stateDir: base,
    ...more,
  })
  return { task, output, requests }
}

describe("a task's sign-in", () => {
  const TOKEN = 'sk-ant-oat01-' + 'Q'.repeat(40)
  const FILE = JSON.stringify({
    tokens: { access_token: 'acc-' + 'Z'.repeat(32) },
  })

  test('a secret file goes only outside /workspace, small and owner-only', () => {
    const ok = spec('/w')
    const file = (path: string, mode?: number) => ({
      ...ok,
      secretFiles: [{ path, content: 'x', mode }],
    })
    expect(taskProblem(file('/root/.codex/auth.json'))).toBeUndefined()
    expect(taskProblem(file('/workspace/auth.json'))).toContain('/workspace')
    expect(taskProblem(file('/workspace'))).toContain('/workspace')
    expect(taskProblem(file('relative/auth.json'))).toContain('absolute')
    expect(taskProblem(file('/root/../workspace/x'))).toContain('/workspace')
    // Paths the guest resolves into the workspace, which comes back to the host.
    expect(taskProblem(file('//workspace/x'))).toContain('/workspace')
    expect(taskProblem(file('/./workspace/x'))).toContain('/workspace')
    expect(taskProblem(file('/root//.codex/auth.json'))).toContain('/workspace')
    expect(taskProblem(file('/root/.codex/'))).toContain('/workspace')
    expect(taskProblem(file('/root/.x', 0o644))).toContain('owner')
    expect(
      taskProblem({
        ...ok,
        secretFiles: [{ path: '/root/x', content: 'a'.repeat(65 * 1024) }],
      }),
    ).toContain('64 KiB')
    expect(taskProblem({ ...ok, secretEnv: { 'A B': 'x' } })).toContain(
      'secret env',
    )
  })

  test('the sign-in is written into the VM at launch, the program gets it, and what it prints never shows it', async () => {
    const { base, workspace } = await folder()
    const put: { path: string; content: string; mode?: number }[] = []
    const fake = fakeVm(base, async ({ options }) => {
      // The program prints its own token, and a line quoting the file's.
      await options.onLine(`token=${options.env.CLAUDE_CODE_OAUTH_TOKEN}`)
      await options.onLine(`access_token: acc-${'Z'.repeat(32)}`)
      await options.onLine('done')
      return 0
    })
    fake.iso.put = async (path, content, mode) => {
      put.push({ path, content: String(content), mode })
    }
    const { task, output } = await run(
      fake,
      base,
      spec(workspace, {
        secretFiles: [{ path: '/root/.codex/auth.json', content: FILE }],
        secretEnv: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      }),
    )
    const end = await task.done
    expect(end.reason).toBe('exited')
    expect(put).toEqual([
      { path: '/root/.codex/auth.json', content: FILE, mode: 0o600 },
    ])
    expect(fake.ran[0]!.options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
    expect(output).toEqual(['token=[secret]', 'access_token: [secret]', 'done'])
    const everything = JSON.stringify({ output, end })
    expect(everything).not.toContain(TOKEN)
    expect(everything).not.toContain('Z'.repeat(32))
  })

  test("a secret can't be moved off the station's proxy by its name", async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async () => 0)
    const { task } = await run(
      fake,
      base,
      spec(workspace, { secretEnv: { HTTPS_PROXY: 'http://elsewhere:1' } }),
    )
    await task.done
    expect(fake.ran[0]!.options.env.HTTPS_PROXY).toBe(GUEST_PROXY)
  })

  test('the host ends the VM at the time limit even when the guest never says it ended', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async ({ options }) => {
      // A guest that ignores its own limit and the abort: it ends only when
      // its VM is killed from the host.
      await new Promise<void>((done) => {
        const wait = setInterval(() => {
          if (fake.closed()) {
            clearInterval(wait)
            done()
          }
        }, 5)
      })
      void options
      throw new Error('the VM went away')
    })
    const started = Date.now()
    const { task } = await run(
      fake,
      base,
      spec(workspace, { timeoutMs: 1000 }),
      {
        hostGraceMs: 200,
      },
    )
    const end = await task.done
    expect(end.reason).toBe('timeout')
    expect(fake.closed()).toBe(true)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test('scrubbing takes the longest secret first and leaves short values alone', () => {
    const secrets = secretValues(
      spec('/w', { secretEnv: { A: 'abcdefgh-long-token', B: 'abc' } }),
    )
    expect(secrets).toEqual(['abcdefgh-long-token'])
    expect(scrub('x abcdefgh-long-token abc', secrets)).toBe('x [secret] abc')
  })
})

describe('a contained task', () => {
  test('a spec is checked before any VM starts', () => {
    const ok = spec('/w')
    expect(taskProblem(ok)).toBeUndefined()
    expect(taskProblem({ ...ok, program: '/bin/sh' })).toContain('name')
    expect(taskProblem({ ...ok, program: '../x' })).toContain('name')
    expect(taskProblem({ ...ok, workspace: 'rel' })).toContain('absolute')
    expect(taskProblem({ ...ok, domains: ['*.example.com'] })).toContain(
      'wildcard',
    )
    expect(taskProblem({ ...ok, domains: ['localhost'] })).toBeDefined()
    expect(taskProblem({ ...ok, domains: ['10.0.0.1'] })).toBeDefined()
    expect(taskProblem({ ...ok, timeoutMs: 2 * 3_600_000 })).toContain('hour')
    expect(taskProblem({ ...ok, env: { 'A B': '1' } })).toContain('env')
    expect(
      taskProblem({ ...ok, route: 'openai' as unknown as 'claude' }),
    ).toContain('route')
  })

  test('a host that is not on the task’s list is refused by the station, and the refusal is recorded outside the VM', async () => {
    const { base, workspace } = await folder()
    let answer = ''
    const fake = fakeVm(base, async ({ station }) => {
      answer = await fromGuest(
        station,
        'CONNECT example.com:443 HTTP/1.1\r\nhost: example.com:443\r\n\r\n',
      )
      return 0
    })
    const { task, requests } = await run(
      fake,
      base,
      spec(workspace, { domains: ['api.openai.com'] }),
    )
    const end = await task.done
    expect(end.reason).toBe('exited')
    expect(answer).toStartWith('HTTP/1.1 403')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      kind: 'connect',
      target: 'example.com',
      allowed: false,
    })
    expect(requests[0]!.result).toContain('not on the whitelist')
    expect(fake.closed()).toBe(true)
  })

  test('a refused host is not an escalation: nothing waits for a person, in mirab escalations or anywhere in the config', async () => {
    // Codex asks for hosts the caller never listed (ab.chatgpt.com); no
    // person watches a task, and its caller owns the allow-list.
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async ({ station }) => {
      for (const host of ['ab.chatgpt.com', 'example.com'])
        await fromGuest(
          station,
          `CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}:443\r\n\r\n`,
        )
      return 0
    })
    const configDir = join(base, 'cfg')
    const { task, requests } = await run(
      fake,
      base,
      spec(workspace, { domains: ['api.openai.com'] }),
    )
    await task.done
    expect(requests.map((r) => [r.target, r.allowed])).toEqual([
      ['ab.chatgpt.com', false],
      ['example.com', false],
    ])
    const { asks } = await import('rixse')
    expect(asks(configDir)).toEqual([])
    const left = await readdir(configDir).catch(() => [] as string[])
    expect(left).not.toContain('asks')
    // And the task's own state, asks included, went with it.
    expect((await readdir(base)).filter((n) => n.includes('.audit-'))).toEqual(
      [],
    )
  })

  test('plain HTTP, another port and an unknown route are refused and recorded too', async () => {
    const { base, workspace } = await folder()
    const answers: string[] = []
    const fake = fakeVm(base, async ({ station }) => {
      for (const bytes of [
        'GET http://example.com/ HTTP/1.1\r\nhost: example.com\r\n\r\n',
        'CONNECT api.openai.com:22 HTTP/1.1\r\nhost: api.openai.com:22\r\n\r\n',
        'POST /claude/v1/messages HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}',
      ])
        answers.push(await fromGuest(station, bytes))
      return 0
    })
    const { task, requests } = await run(
      fake,
      base,
      spec(workspace, { domains: ['api.openai.com'] }),
    )
    await task.done
    expect(answers.map((a) => a.slice(9, 12))).toEqual(['403', '403', '404'])
    expect(requests.map((r) => r.allowed)).toEqual([false, false, false])
    expect(requests.map((r) => r.kind)).toEqual(['http', 'connect', 'route'])
  })

  test('the claude route adds the token from harar on the way out; the VM sends a placeholder and only /v1/messages goes', async () => {
    const { base, workspace } = await folder()
    const harar = join(base, 'h.sock')
    const asked: unknown[] = []
    const hararServer = createServer((conn) => {
      let body = ''
      conn.on('data', (c) => (body += c))
      conn.on('end', () => {
        asked.push(JSON.parse(body))
        conn.end(JSON.stringify({ ok: true, value: 'real-token' }))
      })
    })
    await new Promise<void>((r) => hararServer.listen(harar, r))
    cleanup.push(() => hararServer.close())
    const seen: { path: string; auth: string | null }[] = []
    const api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        seen.push({
          path: new URL(request.url).pathname,
          auth: request.headers.get('authorization'),
        })
        return new Response('{"ok":true}')
      },
    })
    cleanup.push(() => api.stop(true))
    const answers: string[] = []
    let env: Record<string, string> = {}
    const fake = fakeVm(base, async ({ station, options }) => {
      env = options.env
      const post = (path: string) =>
        `POST ${path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer mirab-placeholder\r\ncontent-length: 2\r\n\r\n{}`
      answers.push(await fromGuest(station, post('/claude/v1/messages')))
      answers.push(await fromGuest(station, post('/claude/v1/files')))
      return 0
    })
    const { task, requests } = await run(
      fake,
      base,
      spec(workspace, { route: 'claude' }),
      {
        station: {
          harar: { socket: harar },
          models: { claude: { token: 'personal/claude/OAUTH_TOKEN' } },
        },
        upstream: api.url.origin,
      },
    )
    await task.done
    expect(answers[0]).toStartWith('HTTP/1.1 200')
    expect(answers[1]).toStartWith('HTTP/1.1 403')
    expect(seen).toEqual([{ path: '/v1/messages', auth: 'Bearer real-token' }])
    expect(asked).toEqual([
      { op: 'send', key: 'personal/claude/OAUTH_TOKEN', host: '127.0.0.1' },
    ])
    expect(requests.map((r) => [r.kind, r.target, r.allowed])).toEqual([
      ['route', 'claude/v1/messages', true],
      ['route', 'claude/v1/files', false],
    ])
    // The guest holds a placeholder and the station as its API, never the token.
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('mirab-placeholder')
    expect(env.ANTHROPIC_BASE_URL).toContain('/claude')
    expect(JSON.stringify(env)).not.toContain('real-token')
    expect(JSON.stringify(requests)).not.toContain('real-token')
  })

  test('a route with no secret in station.json starts nothing', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async () => 0)
    await expect(
      run(fake, base, spec(workspace, { route: 'claude' })),
    ).rejects.toThrow('models.claude')
    expect(fake.closed()).toBe(true)
    expect(fake.ran).toHaveLength(0)
  })

  test('stop ends the VM from the host, and nothing comes back', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(
      base,
      ({ options }) =>
        new Promise<number>((done) =>
          options.signal.addEventListener('abort', () => done(130)),
        ),
      { 'notes.md': 'changed by the task\n' },
    )
    const { task } = await run(fake, base, spec(workspace))
    expect(fake.closed()).toBe(false)
    await task.stop()
    expect(fake.closed()).toBe(true)
    expect(await task.done).toEqual({ reason: 'stopped' })
    expect(await readFile(join(workspace, 'notes.md'), 'utf8')).toBe('one\n')
  })

  test('the time limit ends it the same way', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async () => 124)
    const { task } = await run(fake, base, spec(workspace))
    expect(await task.done).toEqual({ reason: 'timeout' })
    expect(fake.closed()).toBe(true)
  })

  test('printing more than the limit ends it', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async ({ options }) => {
      for (let i = 0; i < 100 && !options.signal.aborted; i++)
        await options.onLine('x'.repeat(100))
      return options.signal.aborted ? 130 : 0
    })
    const { task, output } = await run(
      fake,
      base,
      spec(workspace, { maxOutputBytes: 1024 }),
    )
    expect(await task.done).toEqual({ reason: 'output_limit' })
    expect(output.length).toBeLessThan(12)
  })

  test('what it changed comes back to its workspace folder when it ends by itself', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(
      base,
      async ({ options }) => {
        await options.onLine('done')
        return 0
      },
      { 'notes.md': 'one\ntwo\n', 'new.txt': 'made by the task\n' },
    )
    const { task, output } = await run(fake, base, spec(workspace))
    const end = await task.done
    expect(end.reason).toBe('exited')
    expect(end.code).toBe(0)
    expect(end.sync?.written.sort()).toEqual(['new.txt', 'notes.md'])
    expect(output).toEqual(['done'])
    expect(await readFile(join(workspace, 'notes.md'), 'utf8')).toBe(
      'one\ntwo\n',
    )
    expect(fake.ran[0]!.argv).toEqual(['claude', '-p', 'hello'])
    // Nothing of the task is left in mirab's state folder.
    expect((await readdir(base)).filter((n) => n.startsWith('t_'))).toEqual([])
    expect(fake.ran[0]!.options.cwd).toBe('/workspace')
  })

  test('changes larger than the task’s limit do not come back', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async () => 0, { 'big.bin': 'x'.repeat(5000) })
    const { task } = await run(
      fake,
      base,
      spec(workspace, { maxSyncBytes: 1000 }),
    )
    const end = await task.done
    expect(end.sync).toBeUndefined()
    expect(end.note).toContain('nothing came back')
    expect(await readFile(join(workspace, 'notes.md'), 'utf8')).toBe('one\n')
  })

  test('the task’s environment cannot point its program around the station', async () => {
    const { base, workspace } = await folder()
    const fake = fakeVm(base, async () => 0)
    const { task } = await run(
      fake,
      base,
      spec(workspace, { env: { HTTPS_PROXY: 'http://evil:1', MY_FLAG: '1' } }),
    )
    await task.done
    const env = fake.ran[0]!.options.env
    expect(env.HTTPS_PROXY).toBe(GUEST_PROXY)
    expect(env.https_proxy).toBe(GUEST_PROXY)
    expect(env.MY_FLAG).toBe('1')
  })

  test('an audit line counts as let through only when the station passed it on', () => {
    const line = (o: object) => JSON.stringify({ at: 't', zone: 'z', ...o })
    expect(
      requestFromAudit(
        line({ kind: 'connect', host: 'a.com', result: 'closed', up: 1 }),
      ),
    ).toMatchObject({ target: 'a.com', allowed: true })
    expect(
      requestFromAudit(
        line({
          kind: 'connect',
          host: 'a.com',
          result: 'resolves to an address that is not public',
        }),
      )?.allowed,
    ).toBe(false)
    expect(
      requestFromAudit(
        line({
          kind: 'route',
          route: 'claude',
          path: '/v1/messages',
          result: 200,
        }),
      ),
    ).toMatchObject({ target: 'claude/v1/messages', allowed: true })
    // A word this version doesn't know is a refusal, never a pass.
    expect(
      requestFromAudit(line({ kind: 'connect', host: 'a.com', result: 'new' }))
        ?.allowed,
    ).toBe(false)
    expect(requestFromAudit(line({ kind: 'gateway', event: 'held' }))).toBe(
      undefined,
    )
    expect(requestFromAudit('not json')).toBe(undefined)
  })
})
