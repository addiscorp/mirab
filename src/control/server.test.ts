import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { writeVmManifest } from '../../scripts/vm-release'
import {
  MIRAB_RELEASE,
  VM_PLATFORMS,
  vmImagePaths,
  type VmPlatform,
  type VmRole,
} from '../isolation/image'
import { CONTROL_PROTOCOL, eventSchema, operations } from './protocol'
import { serveControl, syncSummary, type ControlOptions } from './server'

async function talk(
  lines: unknown[],
  configDir = '/nonexistent-mirab-config',
  vm?: ControlOptions['vm'],
) {
  const input = new PassThrough()
  const out: Record<string, any>[] = []
  const done = serveControl({
    input,
    write: (line) => {
      expect(line.endsWith('\n')).toBe(true)
      out.push(JSON.parse(line))
    },
    configDir,
    version: '1.2.3',
    self: ['false'],
    vm,
  })
  for (const line of lines)
    input.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
  input.end()
  await done
  return out
}

const hello = { id: 1, op: 'hello', params: { protocol: CONTROL_PROTOCOL } }
const errorOf = (out: Record<string, any>[], id: number) =>
  out.find((f) => f.id === id)?.error?.code
const resultOf = (out: Record<string, any>[], id: number) =>
  out.find((f) => f.id === id)?.result

// A stand-in release bucket, laid out as the release workflow uploads it
// (manifest written by the same function), so `prepare` touches no network.
const platform: VmPlatform = 'linux-x64'
const names = VM_PLATFORMS[platform] as Record<string, string>
const contents = Object.fromEntries(
  Object.keys(names).map((role) => [
    role,
    Buffer.from(`${role} bytes for the control test `.repeat(20_000)),
  ]),
) as Record<string, Buffer>
let bucketRequests: string[] = []
let bucket = new Map<string, Buffer>()
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname.slice(1)
    bucketRequests.push(path)
    const body = bucket.get(path)
    return body
      ? new Response(new Blob([new Uint8Array(body)]))
      : new Response('no', { status: 404 })
  },
})
afterAll(() => server.stop(true))
const base = `http://127.0.0.1:${server.port}`
const offline = 'http://127.0.0.1:9' // discard port: connection refused

/** Publish this mirab's image on the stand-in bucket; `corrupt` swaps the
 *  rootfs for the same bytes gzipped differently (only its sha256 tells). */
async function publish(dir: string, corrupt = false) {
  await mkdir(join(dir, platform), { recursive: true })
  for (const [role, name] of Object.entries(names))
    await writeFile(
      join(dir, platform, `${name}.gz`),
      gzipSync(contents[role]!),
    )
  await writeVmManifest(dir, { commit: 'abc123' })
  if (corrupt)
    await writeFile(
      join(dir, platform, `${names.rootfs}.gz`),
      gzipSync(contents.rootfs!, { level: 1 }),
    )
  bucket = new Map([
    [
      `${MIRAB_RELEASE}/vm/manifest.json`,
      await readFile(join(dir, 'manifest.json')),
    ],
  ])
  for (const name of Object.values(names))
    bucket.set(
      `${MIRAB_RELEASE}/vm/${platform}/${name}.gz`,
      await readFile(join(dir, platform, `${name}.gz`)),
    )
}

/** A machine whose backend is ready, fetching from `from`. */
const machine = (from: string, ready = true): ControlOptions['vm'] => ({
  base: from,
  platform,
  backendReady: () => ready,
  available: () => true,
})

describe('mirab control', () => {
  test('nothing runs before hello', async () => {
    const out = await talk([{ id: 7, op: 'sessions' }])
    expect(errorOf(out, 7)).toBe('not_ready')
  })

  test('hello refuses another protocol, and says its version', async () => {
    const out = await talk([
      { id: 1, op: 'hello', params: { protocol: CONTROL_PROTOCOL + 1 } },
      { id: 2, op: 'sessions' },
    ])
    expect(errorOf(out, 1)).toBe('unsupported_protocol')
    expect(out[0]!.error.message).toContain('1.2.3')
    expect(errorOf(out, 2)).toBe('not_ready')
  })

  test('a bad line is answered, and the next one still works', async () => {
    const out = await talk([
      hello,
      'not json',
      { id: 2, op: 'no_such_op' },
      { id: 3, op: 'constructor' },
      { id: 4, op: 'send', params: { session: 5 } },
      { id: 5, op: 'sessions' },
    ])
    expect(out.find((f) => f.id === null)?.error.code).toBe('bad_request')
    for (const id of [2, 3, 4]) expect(errorOf(out, id)).toBe('bad_request')
    expect(out.find((f) => f.id === 5)?.result).toEqual({ sessions: [] })
  })

  test('operations on a session that is not there name it', async () => {
    const out = await talk([
      hello,
      { id: 2, op: 'send', params: { session: 's_x', text: 'hi' } },
      { id: 3, op: 'stop', params: { session: 's_x' } },
      { id: 4, op: 'requests', params: { session: 's_x' } },
      {
        id: 5,
        op: 'decide',
        params: { session: 's_x', request: 'r_1', decision: 'no' },
      },
      { id: 6, op: 'file_get', params: { session: 's_x', path: '/a' } },
    ])
    for (const id of [2, 3, 4, 5, 6])
      expect(errorOf(out, id)).toBe('no_session')
  })

  test("another program's spawned sessions are out of reach", async () => {
    const out = await talk([
      hello,
      { id: 2, op: 'spawn_stop', params: { session: 'someone-elses' } },
      {
        id: 3,
        op: 'spawn_send',
        params: { session: 'someone-elses', text: 'hi' },
      },
    ])
    expect(errorOf(out, 2)).toBe('no_session')
    expect(errorOf(out, 3)).toBe('no_session')
  })

  test('a project is an absolute path', async () => {
    const out = await talk([
      hello,
      { id: 2, op: 'start', params: { project: 'relative/path' } },
    ])
    expect(errorOf(out, 2)).toBe('bad_request')
  })

  test('availability gives a typed reason and downloads nothing', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'control-'))
    try {
      // No published image for this machine and no vm block: nothing to fetch.
      const none = await talk([hello, { id: 2, op: 'availability' }], base, {
        platform: null,
      })
      expect(resultOf(none, 2).reason).toBe('not_configured')
      await writeFile(
        join(base, 'isolation.json'),
        JSON.stringify({
          vm: {
            kernel: join(base, 'no-kernel'),
            rootfs: join(base, 'no-root'),
          },
        }),
      )
      const missing = await talk([hello, { id: 2, op: 'availability' }], base)
      const result = resultOf(missing, 2)
      expect(result.available).toBe(false)
      expect(result.reason).toBe('image_missing')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test('a fresh machine: availability says image_missing, prepare fetches and verifies it, then it is available and a second prepare is offline', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const config = join(root, 'config')
      bucketRequests = []
      const before = await talk(
        [hello, { id: 2, op: 'availability' }],
        config,
        machine(base),
      )
      expect(resultOf(before, 2)).toMatchObject({
        available: false,
        reason: 'image_missing',
      })
      expect(resultOf(before, 2).detail).toContain('prepare')
      expect(bucketRequests).toEqual([]) // availability downloads nothing

      const out = await talk(
        [hello, { id: 2, op: 'prepare' }, { id: 3, op: 'prepare' }],
        config,
        machine(base),
      )
      for (const id of [2, 3])
        expect(resultOf(out, id)).toMatchObject({ available: true })
      // Two at once: one download.
      expect(
        bucketRequests.filter((r) => r.endsWith('manifest.json')),
      ).toHaveLength(1)
      const paths = vmImagePaths(config)
      for (const role of Object.keys(names))
        expect(
          (await readFile(paths[role as VmRole])).equals(contents[role]!),
        ).toBe(true)
      const progress = out.filter((f) => f.event === 'prepare_progress')
      expect(new Set(progress.map((p) => p.file))).toEqual(
        new Set(Object.keys(names)),
      )
      const last = progress.at(-1)!
      expect(last.image_done).toBe(last.image_total)
      expect(last.done).toBe(last.total)
      expect(
        progress.every(
          (p, i) => i === 0 || p.image_done >= progress[i - 1]!.image_done,
        ),
      ).toBe(true)
      expect(
        out.some(
          (f) =>
            f.event === 'prepare_log' && /verified and installed/.test(f.line),
        ),
      ).toBe(true)
      for (const f of out.filter((f) => f.event))
        expect(eventSchema.safeParse(f).success).toBe(true)
      // Every event comes before the answer it belongs to.
      expect(out.findIndex((f) => f.id === 2)).toBeGreaterThan(
        out.indexOf(last),
      )

      const after = await talk(
        [hello, { id: 2, op: 'availability' }],
        config,
        machine(base),
      )
      expect(resultOf(after, 2)).toEqual({
        available: true,
        backend: expect.any(String),
      })

      // Installed: no network, no events, the same answer.
      bucketRequests = []
      const again = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(offline),
      )
      expect(resultOf(again, 2)).toMatchObject({ available: true })
      expect(again.filter((f) => f.event)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('prepare refuses a file that is not the published one and installs nothing', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'), true)
      const config = join(root, 'config')
      const out = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(base),
      )
      const result = resultOf(out, 2)
      expect(result).toMatchObject({
        available: false,
        reason: 'image_unavailable',
      })
      expect(result.detail).toMatch(/refusing .*rootfs\.ext4\.gz: sha256/)
      expect(existsSync(vmImagePaths(config).record)).toBe(false)
      expect(existsSync(vmImagePaths(config).rootfs)).toBe(false)
      const still = await talk(
        [hello, { id: 2, op: 'availability' }],
        config,
        machine(base),
      )
      expect(resultOf(still, 2).reason).toBe('image_missing')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('without the backend (no /dev/kvm, no hypervisor) neither says prepare would help, and nothing is fetched', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const config = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      bucketRequests = []
      const out = await talk(
        [hello, { id: 2, op: 'availability' }, { id: 3, op: 'prepare' }],
        config,
        machine(base, false),
      )
      for (const id of [2, 3])
        expect(resultOf(out, id)).toMatchObject({
          available: false,
          reason: 'backend_unavailable',
        })
      expect(bucketRequests).toEqual([])
    } finally {
      await rm(config, { recursive: true, force: true })
    }
  })

  test('a task is answered first, then its output, its requests and its end; a bad spec starts nothing', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'ct-'))
    const workspace = join(base, 'w')
    await mkdir(workspace)
    const input = new PassThrough()
    const out: Record<string, any>[] = []
    let ended: () => void
    const exited = new Promise<void>((r) => (ended = r))
    let booted = 0
    const iso = {
      level: 'vm',
      backend: 'fake',
      label: 'fake',
      guestPath: (p: string) => p,
      put: async () => {},
      exec: async (_argv: string[], options: any) => {
        await options.onLine('hello from the guest')
        return 0
      },
      files: { list: async () => [], read: async () => Buffer.alloc(0) },
      onGuestConnect: async () => {},
      close: async () => {},
    }
    const done = serveControl({
      input,
      write: (line) => {
        const frame = JSON.parse(line)
        out.push(frame)
        if (frame.event === 'task_exited') ended()
      },
      configDir: join(base, 'cfg'),
      version: '1.2.3',
      self: ['false'],
      boot: async () => {
        booted++
        return iso as any
      },
    })
    const task = {
      program: 'claude',
      args: ['-p', 'hi'],
      workspace,
      domains: [],
      timeout_ms: 60_000,
      max_output_bytes: 4096,
      max_sync_bytes: 4096,
    }
    try {
      for (const line of [
        hello,
        { id: 2, op: 'task', params: { ...task, program: '/bin/sh' } },
        { id: 3, op: 'task', params: { ...task, domains: ['*.example.com'] } },
        { id: 4, op: 'task', params: { ...task, workspace: 'relative' } },
        { id: 5, op: 'task_stop', params: { session: 't_none' } },
        { id: 6, op: 'task', params: task },
      ])
        input.write(JSON.stringify(line) + '\n')
      await exited
      for (const id of [2, 3, 4]) expect(errorOf(out, id)).toBe('bad_request')
      expect(errorOf(out, 5)).toBe('no_session')
      expect(booted).toBe(1)
      const answer = out.findIndex((f) => f.id === 6)
      const session = out[answer]!.result.session
      const events = out.filter((f) => f.session === session)
      expect(events.map((e) => e.event)).toEqual(['task_output', 'task_exited'])
      expect(out.findIndex((f) => f.event === 'task_output')).toBeGreaterThan(
        answer,
      )
      expect(events[0]!.line).toBe('hello from the guest')
      expect(events[1]).toMatchObject({ reason: 'exited', code: 0 })
    } finally {
      input.end()
      await done
      await rm(base, { recursive: true, force: true })
    }
  })

  test('the sync summary carries everything the protocol names', () => {
    const summary = syncSummary({
      written: ['a'],
      deleted: ['b'],
      conflicts: [{ path: 'c', reason: 'both' }],
      held: [{ path: 'agent/x', reason: 'self' }],
      rejected: [{ path: 'd', reason: 'link' }],
      recovery: { directory: '/r', note: '/r/n' },
    })
    expect(operations.stop.result.parse({ sync: summary }).sync).toEqual(
      summary,
    )
  })

  test('an event from a VM that does not fit is not passed on', () => {
    expect(
      eventSchema.safeParse({ event: 'held', session: 's', request: {} })
        .success,
    ).toBe(false)
  })
})
