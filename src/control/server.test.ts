import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import {
  latestJson,
  POINTER,
  setLatest,
  publishGuest,
  throwawayKeys,
  versionAt,
} from '../../scripts/fixtures/guest-bucket'
import { prepareVm } from '../isolation'
import {
  ensureVmImage,
  VM_PLATFORMS,
  vmImagePaths,
  type VmPlatform,
  type VmRole,
} from '../isolation/image'
import { CONTROL_PROTOCOL, eventSchema, operations } from './protocol'
import { serveControl, syncSummary, type ControlOptions } from './server'

/** The same gzip with another OS byte in its header: it unpacks to the same
 *  bytes and has the same size, so only its sha256 differs. */
const sameBytesOtherStream = (bytes: Buffer) => {
  const gz = gzipSync(bytes)
  gz[9] = gz[9] === 255 ? 0 : 255
  return gz
}

async function talk(
  lines: unknown[],
  configDir = '/nonexistent-mirab-config',
  vm?: ControlOptions['vm'],
) {
  const input = new PassThrough()
  const out: Record<string, any>[] = []
  // The client stays until every request it sent is answered, then leaves
  // (leaving cancels what is still running, e.g. a `prepare`).
  const ids = lines.flatMap((l) =>
    typeof l === 'object' && l && 'id' in l ? [(l as { id: unknown }).id] : [],
  )
  const answered = () =>
    ids.every((id) => out.some((f) => f.id === id && 'ok' in f))
  let allAnswered = () => {}
  const waiting = new Promise<void>((r) => (allAnswered = r))
  const done = serveControl({
    input,
    write: (line) => {
      expect(line.endsWith('\n')).toBe(true)
      out.push(JSON.parse(line))
      if (answered()) allAnswered()
    },
    configDir,
    version: '1.2.3',
    self: ['false'],
    vm,
  })
  for (const line of lines)
    input.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
  if (!answered()) await Promise.race([waiting, done])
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
/** How the stand-in serves a file other than whole: `hang` sends half and
 *  then nothing until the client goes; `cut` sends half and drops the
 *  connection; `stream` sends it whole with no Content-Length. */
let serving = new Map<string, 'hang' | 'cut' | 'stream'>()
/** Requests the client went away from. */
let abandoned: string[] = []
let onAbandon: (() => void) | undefined
/** While set, the manifest is held until it resolves. */
let manifestGate: Promise<void> | undefined
const server = Bun.serve({
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname.slice(1)
    bucketRequests.push(path)
    if (path.endsWith('manifest.json')) await manifestGate
    const body = bucket.get(path)
    if (!body) return new Response('no', { status: 404 })
    const how = serving.get(path)
    if (!how) return new Response(new Blob([new Uint8Array(body)]))
    const half = body.subarray(0, Math.floor(body.length / 2))
    return new Response(
      new ReadableStream({
        start(c) {
          if (how === 'stream') {
            c.enqueue(new Uint8Array(body))
            c.close()
            return
          }
          c.enqueue(new Uint8Array(half))
          if (how === 'cut') setTimeout(() => c.error(new Error('cut')), 20)
        },
        cancel() {
          abandoned.push(path)
          onAbandon?.()
        },
      }),
    )
  },
})
afterAll(() => server.stop(true))
const base = `http://127.0.0.1:${server.port}`
const offline = 'http://127.0.0.1:9' // discard port: connection refused

/** The stand-in bucket's key and its one mirab-guest version. */
const key = throwawayKeys()
const VERSION = versionAt(1_796_225_574)

/** Where the bucket serves the rootfs: under its sha256 (set by publish). */
let rootfsBlob = ''

/** Publish mirab-guest VERSION on the stand-in bucket, latest pointing at it;
 *  `corrupt` swaps the rootfs for the same bytes and size gzipped
 *  differently (only its sha256 tells). */
async function publish(dir: string, corrupt = false) {
  const files = await publishGuest(dir, {
    version: VERSION,
    key,
    contents: { [platform]: contents },
    tamper: async (d) => {
      rootfsBlob = JSON.parse(await readFile(join(d, 'manifest.json'), 'utf8'))
        .platforms[platform].rootfs.file
      if (corrupt)
        await writeFile(
          join(d, rootfsBlob),
          sameBytesOtherStream(contents.rootfs!),
        )
    },
  })
  serving = new Map()
  abandoned = []
  manifestGate = undefined
  bucket = new Map(files)
  setLatest(bucket, VERSION)
}

/** A machine whose backend is ready, fetching from `from`. */
const machine = (from: string, ready = true): ControlOptions['vm'] => ({
  base: from,
  publicKeys: key.publicKeys,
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
      // Every event, of any kind, comes before both answers.
      const lastEvent = Math.max(...out.map((f, i) => (f.event ? i : -1)))
      for (const id of [2, 3])
        expect(out.findIndex((f) => f.id === id)).toBeGreaterThan(lastEvent)

      const after = await talk(
        [hello, { id: 2, op: 'availability' }],
        config,
        machine(base),
      )
      expect(resultOf(after, 2)).toEqual({
        available: true,
        backend: expect.any(String),
      })

      // Installed and latest: one small request, no download, no events.
      bucketRequests = []
      const again = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(base),
      )
      expect(resultOf(again, 2)).toMatchObject({ available: true })
      expect(again.filter((f) => f.event)).toEqual([])
      expect(bucketRequests).toEqual([POINTER])

      // Installed and offline: the same answer, and a line saying it kept
      // the installed image.
      const offlineAgain = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(offline),
      )
      expect(resultOf(offlineAgain, 2)).toMatchObject({ available: true })
      expect(offlineAgain.filter((f) => f.event)).toEqual([
        {
          event: 'prepare_log',
          line: expect.stringMatching(
            new RegExp(
              `could not check for a newer VM image .*; keeping the installed mirab-guest ${VERSION}`,
            ),
          ),
        },
      ])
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
      // The kernel came first and was verified, but nothing is installed
      // until every file is: no kernel, no record, no stage, no lock.
      expect(readdirSync(vmImagePaths(config).dir)).toEqual([])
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

  test('prepare and a task starting its VM at the same moment share one download', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const config = join(root, 'config')
      bucketRequests = []
      let open = () => {}
      manifestGate = new Promise<void>((r) => (open = r))
      const prepared = talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(base),
      )
      // What `task` does on its way to a VM (requireVm → prepareVm).
      const task = prepareVm(config, {
        want: true,
        base,
        publicKeys: key.publicKeys,
        platform,
        backendReady: () => true,
      })
      // Both have asked before the bucket answers anything.
      await new Promise((r) => setTimeout(r, 100))
      open()
      const [out, vm] = await Promise.all([prepared, task])
      expect(resultOf(out, 2)).toMatchObject({ available: true })
      expect(vm.vmUnavailable).toBeUndefined()
      expect(vm.host.vm?.rootfs).toBe(vmImagePaths(config).rootfs)
      expect(
        bucketRequests.filter((r) => r.endsWith('manifest.json')),
      ).toHaveLength(1)
      expect(
        bucketRequests.filter((r) => r.endsWith(`${names.rootfs}.gz`)),
      ).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('another process downloading: prepare waits for its lock, then finds the image installed', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    const holder = Bun.spawn(['sleep', '60'])
    try {
      await publish(join(root, 'bucket'))
      // The image as the other process installs it.
      const other = join(root, 'other')
      await ensureVmImage({
        configDir: other,
        base,
        platform,
        publicKeys: key.publicKeys,
      })
      const config = join(root, 'config')
      const paths = vmImagePaths(config)
      await mkdir(paths.dir, { recursive: true })
      await writeFile(join(paths.dir, '.lock'), `${holder.pid} other\n`)
      bucketRequests = []
      let settled = false
      const waiting = ensureVmImage({
        configDir: config,
        base,
        platform,
        publicKeys: key.publicKeys,
      })
      waiting.finally(() => (settled = true)).catch(() => {})
      await new Promise((r) => setTimeout(r, 300))
      expect(settled).toBe(false) // it waits on the live holder
      // The store first, the record last: as an install does.
      await cp(
        join(vmImagePaths(other).dir, 'store'),
        join(paths.dir, 'store'),
        {
          recursive: true,
        },
      )
      await writeFile(
        join(paths.dir, 'guest.json'),
        await readFile(join(vmImagePaths(other).dir, 'guest.json')),
      )
      await rm(join(paths.dir, '.lock'))
      expect(await waiting).toBe('installed')
      expect(bucketRequests).toEqual([])
      expect(readdirSync(paths.dir).sort()).toEqual(['guest.json', 'store'])
    } finally {
      holder.kill()
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a client that leaves stops its prepare: the download is abandoned and its stage removed', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const rootfs = rootfsBlob
      serving.set(rootfs, 'hang')
      const gaveUp = new Promise<void>((r) => (onAbandon = r))
      const config = join(root, 'config')
      const paths = vmImagePaths(config)
      const input = new PassThrough()
      let started = () => {}
      const midway = new Promise<void>((r) => (started = r))
      const out: Record<string, any>[] = []
      const done = serveControl({
        input,
        write: (line) => {
          const f = JSON.parse(line)
          out.push(f)
          if (f.event === 'prepare_progress' && f.file === 'rootfs') started()
        },
        configDir: config,
        version: '1.2.3',
        self: ['false'],
        vm: machine(base),
      })
      input.write(JSON.stringify(hello) + '\n')
      input.write(JSON.stringify({ id: 2, op: 'prepare' }) + '\n')
      await midway
      expect(
        readdirSync(paths.dir).some((n) => n.startsWith('.download-')),
      ).toBe(true)
      input.end() // the client is gone (Ava quit, or SIGTERM closed stdin)
      const left = await Promise.race([
        done.then(() => 'returned'),
        new Promise((r) => setTimeout(() => r('still downloading'), 10_000)),
      ])
      expect(left).toBe('returned')
      // The bucket sees the connection go (a moment later, on its side).
      expect(
        await Promise.race([
          gaveUp.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 5_000)),
        ]),
      ).toBe(true)
      expect(abandoned).toContain(rootfs)
      expect(readdirSync(paths.dir)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('stages a killed download left behind, and a dead holder’s lock, are removed by the next prepare; a live process’s stage is not', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const config = join(root, 'config')
      const paths = vmImagePaths(config)
      // A process killed mid-download: its stage (named for its pid) and its lock.
      const dead = Bun.spawnSync(['true']).pid
      const stage = `.download-${dead}-AbC123`
      await mkdir(join(paths.dir, stage), { recursive: true })
      await writeFile(join(paths.dir, stage, 'rootfs'), 'half an image')
      await writeFile(join(paths.dir, '.lock'), `${dead} gone\n`)
      // A live process's stage is never touched.
      const live = `.download-${process.pid}-LiVe00`
      await mkdir(join(paths.dir, live))
      const out = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(base),
      )
      expect(resultOf(out, 2)).toMatchObject({ available: true })
      expect(readdirSync(paths.dir).sort()).toEqual(
        ['guest.json', live, 'store'].sort(),
      )
      await rm(join(paths.dir, live), { recursive: true })
      // Installed already: a dead process's stage left since is swept with
      // no download.
      await mkdir(join(paths.dir, `.download-${dead}-XyZ789`))
      bucketRequests = []
      const again = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(offline),
      )
      expect(resultOf(again, 2)).toMatchObject({ available: true })
      expect(existsSync(join(paths.dir, `.download-${dead}-XyZ789`))).toBe(
        false,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a cut or empty record reads as not installed, and prepare installs the image again', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const config = join(root, 'config')
      for (const damage of ['cut', 'empty'] as const) {
        await talk([hello, { id: 2, op: 'prepare' }], config, machine(base))
        // Where the installed files are, by the record as it stands.
        const paths = vmImagePaths(config)
        const whole = await readFile(paths.record, 'utf8')
        // A power cut mid-install: half-written files, a record cut short.
        for (const f of [paths.kernel, paths.rootfs]) {
          await chmod(f, 0o644)
          await writeFile(f, 'half')
        }
        await writeFile(
          paths.record,
          damage === 'cut' ? whole.slice(0, whole.length / 2) : '',
        )
        const before = await talk(
          [hello, { id: 2, op: 'availability' }],
          config,
          machine(base),
        )
        expect(resultOf(before, 2)).toMatchObject({
          available: false,
          reason: 'image_missing',
        })
        bucketRequests = []
        const out = await talk(
          [hello, { id: 2, op: 'prepare' }],
          config,
          machine(base),
        )
        expect(resultOf(out, 2)).toMatchObject({ available: true })
        expect(bucketRequests.length).toBeGreaterThan(0)
        expect(JSON.parse(await readFile(paths.record, 'utf8')).source).toBe(
          'release',
        )
        expect(
          (await readFile(vmImagePaths(config).rootfs)).equals(
            contents.rootfs!,
          ),
        ).toBe(true)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a body cut off mid-way is refused and leaves nothing behind', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      serving.set(rootfsBlob, 'cut')
      const config = join(root, 'config')
      const out = await talk(
        [hello, { id: 2, op: 'prepare' }],
        config,
        machine(base),
      )
      expect(resultOf(out, 2)).toMatchObject({
        available: false,
        reason: 'image_unavailable',
      })
      expect(readdirSync(vmImagePaths(config).dir)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a body longer than the manifest says is refused at once: done never passes total', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const rootfs = rootfsBlob
      bucket.set(
        rootfs,
        Buffer.concat([bucket.get(rootfs)!, Buffer.alloc(64 * 1024)]),
      )
      // With a Content-Length (refused before reading) and without one
      // (refused at the first byte past the size).
      for (const how of [undefined, 'stream'] as const) {
        if (how) serving.set(rootfs, how)
        const config = join(root, `config-${how ?? 'length'}`)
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
        expect(result.detail).toMatch(/more than the manifest's \d+ bytes/)
        for (const p of out.filter((f) => f.event === 'prepare_progress')) {
          expect(p.done).toBeLessThanOrEqual(p.total)
          expect(p.image_done).toBeLessThanOrEqual(p.image_total)
        }
        expect(readdirSync(vmImagePaths(config).dir)).toEqual([])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('image_info says what prepare would fetch; prepare takes a version, and says image_incompatible for one this mirab cannot run', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      await publish(join(root, 'bucket'))
      const NEWER = versionAt(1_796_311_974)
      for (const [k, v] of await publishGuest(join(root, 'newer'), {
        version: NEWER,
        key,
        contents: { [platform]: contents },
        edit: (m) => void (m.min_mirab = '99.0.0'),
      }))
        bucket.set(k, v)
      const config = join(root, 'config')
      bucketRequests = []
      const out = await talk(
        [
          hello,
          { id: 2, op: 'image_info', params: {} },
          { id: 3, op: 'prepare', params: { version: NEWER } },
          { id: 4, op: 'prepare', params: { version: VERSION } },
        ],
        config,
        machine(base),
      )
      // The answers are what the protocol says (checked before any matcher).
      for (const id of [2, 3, 4]) {
        const parsed = operations[
          id === 2 ? 'image_info' : 'prepare'
        ].result.safeParse(resultOf(out, id))
        expect(parsed.error?.message).toBeUndefined()
      }
      expect(resultOf(out, 2)).toMatchObject({
        version: VERSION,
        compatible: true,
        current: false,
        download_bytes: expect.any(Number),
        disk_bytes: Object.values(contents).reduce((n, b) => n + b.length, 0),
      })
      expect(resultOf(out, 3)).toMatchObject({
        available: false,
        reason: 'image_incompatible',
        detail: expect.stringMatching(/needs mirab 99\.0\.0 or newer/),
      })
      expect(resultOf(out, 4)).toMatchObject({ available: true })
      expect(
        JSON.parse(await readFile(vmImagePaths(config).record, 'utf8')).version,
      ).toBe(VERSION)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('image_info and prepare take `programs`: one provider turned on fetches its layer (and what it needs), not the others', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      const layer = (name: string, requires: string[] = []) => ({
        name,
        requires,
        version: '1.2.3',
        bytes: Buffer.from(`hsqs the ${name} layer `.repeat(10_000)),
      })
      bucket = new Map(
        await publishGuest(join(root, 'bucket'), {
          version: VERSION,
          key,
          contents: { [platform]: contents },
          layers: {
            [platform]: [
              layer('bun'),
              layer('claude'),
              layer('codex', ['bun']),
            ],
          },
        }),
      )
      setLatest(bucket, VERSION)
      const sizes = Object.fromEntries(
        (
          JSON.parse(bucket.get(`${VERSION}/manifest.json`)!.toString('utf8'))
            .platforms[platform].layers as { name: string; size: number }[]
        ).map((l) => [l.name, l.size]),
      )
      const config = join(root, 'config')
      bucketRequests = []
      const out = await talk(
        [
          hello,
          { id: 2, op: 'image_info', params: {} },
          { id: 3, op: 'image_info', params: { programs: ['codex'] } },
          { id: 4, op: 'prepare', params: { programs: ['codex'] } },
        ],
        config,
        machine(base),
      )
      for (const id of [2, 3, 4]) {
        const parsed = operations[
          id === 4 ? 'prepare' : 'image_info'
        ].result.safeParse(resultOf(out, id))
        expect(parsed.error?.message).toBeUndefined()
      }
      const layersOf = (id: number) =>
        (resultOf(out, id).files as Record<string, any>[])
          .filter((f) => f.kind === 'layer')
          .map((f) => [f.name, f.wanted, f.download_bytes])
      // Every layer by default; with codex named, codex and the bun it needs.
      expect(layersOf(2)).toEqual([
        ['bun', true, sizes.bun],
        ['claude', true, sizes.claude],
        ['codex', true, sizes.codex],
      ])
      expect(layersOf(3)).toEqual([
        ['bun', true, sizes.bun],
        ['claude', false, 0],
        ['codex', true, sizes.codex],
      ])
      expect(
        resultOf(out, 2).download_bytes - resultOf(out, 3).download_bytes,
      ).toBe(sizes.claude)
      expect(
        (resultOf(out, 3).files as Record<string, any>[]).find(
          (f) => f.name === 'codex',
        ),
      ).toMatchObject({ version: '1.2.3', requires: ['bun'], installed: false })
      expect(resultOf(out, 4)).toMatchObject({ available: true })
      expect(vmImagePaths(config).layers.map((l) => l.name)).toEqual([
        'bun',
        'codex',
      ])
      expect(bucketRequests.some((r) => r.endsWith('/claude.sqfs'))).toBe(false)
      // Progress names each file downloaded, the layers by their names.
      expect(
        [
          ...new Set(
            out
              .filter((f) => f.event === 'prepare_progress')
              .map((f) => f.file),
          ),
        ].sort(),
      ).toEqual(['bun', 'codex', 'kernel', 'rootfs'])
      // Turning Claude on later fetches only its layer.
      bucketRequests = []
      const later = await talk(
        [
          hello,
          { id: 2, op: 'image_info', params: { programs: ['claude'] } },
          { id: 3, op: 'prepare', params: { programs: ['claude'] } },
        ],
        config,
        machine(base),
      )
      expect(resultOf(later, 2)).toMatchObject({
        download_bytes: sizes.claude,
        installed: VERSION,
        current: false,
      })
      expect(resultOf(later, 3)).toMatchObject({ available: true })
      expect(bucketRequests.filter((r) => r.startsWith('blobs/'))).toHaveLength(
        1,
      )
      expect(vmImagePaths(config).layers.map((l) => l.name)).toEqual([
        'bun',
        'claude',
        'codex',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a hand-built image on a machine with no published image: available, and prepare says so too', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'control-prepare-'))
    try {
      const noImage = { platform: null, available: () => true } as const
      // Nothing there: prepare can't help, and says what availability says.
      const empty = join(root, 'empty')
      const none = await talk(
        [hello, { id: 2, op: 'availability' }, { id: 3, op: 'prepare' }],
        empty,
        noImage,
      )
      for (const id of [2, 3])
        expect(resultOf(none, id)).toMatchObject({
          available: false,
          reason: 'not_configured',
        })
      // `bun run vm:image` on, say, linux-arm64.
      const config = join(root, 'config')
      const paths = vmImagePaths(config)
      await mkdir(paths.dir, { recursive: true })
      await writeFile(paths.kernel, 'a kernel')
      await writeFile(paths.rootfs, 'a rootfs')
      await writeFile(
        paths.record,
        JSON.stringify({ kernel: {}, rootfs: {}, built: 'now' }),
      )
      bucketRequests = []
      const out = await talk(
        [hello, { id: 2, op: 'availability' }, { id: 3, op: 'prepare' }],
        config,
        noImage,
      )
      for (const id of [2, 3])
        expect(resultOf(out, id)).toMatchObject({ available: true })
      // What a task's VM start does with it.
      expect(await ensureVmImage({ configDir: config, platform: null })).toBe(
        'local',
      )
      expect(bucketRequests).toEqual([])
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
