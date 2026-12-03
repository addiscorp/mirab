// One download across processes: real mirab processes started at the same
// moment against one fresh config dir share <config dir>/vm/.lock, so the
// stand-in bucket serves the image once and every caller gets it. And the
// stall timeout: a body that stops fails, a slow one that keeps going doesn't.
import { afterAll, describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  latestJson,
  POINTER,
  setLatest,
  publishGuest,
  throwawayKeys,
  versionAt,
} from '../../scripts/fixtures/guest-bucket'
import {
  ensureVmImage,
  VM_PLATFORMS,
  vmImagePaths,
  type VmPlatform,
} from './image'

const platform: VmPlatform = 'linux-x64'
const names = VM_PLATFORMS[platform] as Record<string, string>
const contents = Object.fromEntries(
  Object.keys(names).map((role) => [
    role,
    Buffer.from(`${role} bytes for the lock test `.repeat(20_000)),
  ]),
) as Record<string, Buffer>
const key = throwawayKeys()
const version = versionAt(1_796_225_574)
/** Where the bucket serves the rootfs: under its sha256 (set by publish). */
let rootfsPath = ''

let requests: string[] = []
let bucket = new Map<string, Buffer>()
/** `hang`: half, then nothing. `slow`: 64 bytes every 50 ms. */
let serving: 'hang' | 'slow' | undefined
const server = Bun.serve({
  port: 0,
  idleTimeout: 0,
  fetch(req) {
    const path = new URL(req.url).pathname.slice(1)
    requests.push(path)
    const body = bucket.get(path)
    if (!body) return new Response('no', { status: 404 })
    if (!serving || path !== rootfsPath)
      return new Response(new Blob([new Uint8Array(body)]))
    const how = serving
    let timer: ReturnType<typeof setInterval> | undefined
    return new Response(
      new ReadableStream({
        start(c) {
          if (how === 'hang') {
            c.enqueue(new Uint8Array(body.subarray(0, body.length >> 1)))
            return
          }
          let at = 0
          timer = setInterval(() => {
            c.enqueue(new Uint8Array(body.subarray(at, at + 64)))
            at += 64
            if (at >= body.length) {
              clearInterval(timer)
              c.close()
            }
          }, 50)
        },
        cancel() {
          clearInterval(timer)
        },
      }),
    )
  },
})
afterAll(() => server.stop(true))
const base = `http://127.0.0.1:${server.port}`

async function publish(dir: string) {
  bucket = await publishGuest(dir, {
    version,
    key,
    contents: { [platform]: contents },
  })
  setLatest(bucket, version)
  rootfsPath = JSON.parse(
    bucket.get(`${version}/manifest.json`)!.toString('utf8'),
  ).platforms[platform].rootfs.file
}

const image = resolve(import.meta.dir, 'image.ts')
/** Each child waits for the same instant, then asks for the image. */
const child = `
const [configDir, base, at, keys] = process.argv.slice(-4)
const { ensureVmImage } = await import(${JSON.stringify(image)})
await Bun.sleep(Math.max(0, Number(at) - Date.now()))
try {
  console.log(JSON.stringify({ ok: await ensureVmImage({ configDir, base, platform: 'linux-x64', publicKeys: JSON.parse(keys), bundledVz: null, stampDamaged: null }) }))
} catch (e) {
  console.log(JSON.stringify({ error: e.message }))
}
`

async function together(configDir: string, n: number) {
  const at = Date.now() + 2_000
  const procs = Array.from({ length: n }, () =>
    Bun.spawn(
      [
        process.execPath,
        '-e',
        child,
        configDir,
        base,
        String(at),
        JSON.stringify(key.publicKeys),
      ],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    ),
  )
  return Promise.all(
    procs.map(async (p) => {
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ])
      return { code, err, ...JSON.parse(out.trim().split('\n').at(-1) || '{}') }
    }),
  )
}

const deadPid = () => Bun.spawnSync(['true']).pid

describe('the image lock, across real processes', () => {
  for (const stale of [false, true])
    test(`8 processes at the same moment${stale ? ', over a dead holder’s lock' : ''}: one download, every caller gets the image`, async () => {
      await mkdir(resolve('.tmp'), { recursive: true })
      const root = await mkdtemp(join(resolve('.tmp'), 'image-lock-'))
      try {
        await publish(join(root, 'bucket'))
        for (let round = 0; round < 3; round++) {
          const config = join(root, `config-${round}`)
          const paths = vmImagePaths(config)
          if (stale) {
            await mkdir(paths.dir, { recursive: true })
            await writeFile(join(paths.dir, '.lock'), `${deadPid()} gone\n`)
          }
          requests = []
          const results = await together(config, 8)
          for (const r of results) {
            expect(r.error).toBeUndefined()
            expect(r.code).toBe(0)
          }
          expect(results.filter((r) => r.ok === 'downloaded')).toHaveLength(1)
          expect(results.filter((r) => r.ok === 'installed')).toHaveLength(7)
          expect(
            requests.filter((r) => r.endsWith('manifest.json')),
          ).toHaveLength(1)
          expect(requests.filter((r) => r === rootfsPath)).toHaveLength(1)
          // The record and the store, with one file per role: no stage, no
          // lock, nothing a second download left.
          expect(readdirSync(paths.dir).sort()).toEqual(['guest.json', 'store'])
          expect(
            readdirSync(join(paths.dir, 'store'))
              .flatMap((sha) => readdirSync(join(paths.dir, 'store', sha)))
              .sort(),
          ).toEqual(['rootfs.ext4', 'vmlinux'])
          expect(
            (await readFile(vmImagePaths(config).rootfs)).equals(
              contents.rootfs!,
            ),
          ).toBe(true)
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }, 120_000)
})

describe('the stall timeout', () => {
  test('a body that stops sending fails after the idle time and leaves nothing', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'image-stall-'))
    try {
      await publish(join(root, 'bucket'))
      serving = 'hang'
      const config = join(root, 'config')
      const started = Date.now()
      await expect(
        ensureVmImage({
          configDir: config,
          base,
          platform,
          idleMs: 300,
          publicKeys: key.publicKeys,
        }),
      ).rejects.toThrow(/stalled: no bytes for 300 ms/)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(readdirSync(vmImagePaths(config).dir)).toEqual([])
    } finally {
      serving = undefined
      await rm(root, { recursive: true, force: true })
    }
  })

  test('a slow body that keeps sending is never cut off', async () => {
    await mkdir(resolve('.tmp'), { recursive: true })
    const root = await mkdtemp(join(resolve('.tmp'), 'image-stall-'))
    try {
      await publish(join(root, 'bucket'))
      serving = 'slow'
      const config = join(root, 'config')
      const size = bucket.get(rootfsPath)!.length
      const started = Date.now()
      // Each 64-byte piece comes 50 ms apart, well inside the 300 ms limit,
      // but the whole body takes far longer than it.
      expect(
        await ensureVmImage({
          configDir: config,
          base,
          platform,
          idleMs: 300,
          publicKeys: key.publicKeys,
        }),
      ).toBe('downloaded')
      expect(Date.now() - started).toBeGreaterThan(
        Math.min(3_000, (size / 64) * 50 * 0.8),
      )
      expect(
        (await readFile(vmImagePaths(config).rootfs)).equals(contents.rootfs!),
      ).toBe(true)
    } finally {
      serving = undefined
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})
