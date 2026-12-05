// scripts/r2.ts against a local S3 stand-in: a path-style bucket in memory,
// speaking the parts of the S3 API Bun's client uses (PUT, GET, HEAD, DELETE,
// ListObjectsV2). The CLI runs as release.yml runs it: a separate `bun`
// process with the STAGING_* environment.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'
import { S3Client } from 'bun'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import {
  ATTEMPT,
  MANIFEST,
  RETRY_DELAYS_MS,
  clean,
  explain,
  fetchStaged,
  sha256,
  stage,
  type StagedFile,
} from './r2'

const BUCKET = 'mirab-staging'
const objects = new Map<string, Uint8Array>()
/** Requests for a key still to fail. GET: 'cut' serves half the bytes,
 *  'error' a 500, 'stall' never answers, 'swap' the right length of wrong
 *  bytes, 'hang' answers and sends half the body, then nothing, never ending
 *  it. PUT: 'error' a 500. */
type How = 'cut' | 'error' | 'stall' | 'swap' | 'hang'
const failing = new Map<string, { times: number; how: How; on?: 'PUT' }>()
let server: ReturnType<typeof Bun.serve>
let s3: S3Client
let env: Record<string, string>
const tmpRoot = join(import.meta.dir, '..', '.tmp')

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const [, bucket, ...rest] = url.pathname.split('/')
      if (bucket !== BUCKET)
        return new Response('NoSuchBucket', { status: 404 })
      const key = decodeURIComponent(rest.join('/'))
      if (
        req.method === 'GET' &&
        key === '' &&
        url.searchParams.get('list-type') === '2'
      ) {
        const prefix = url.searchParams.get('prefix') ?? ''
        const after = url.searchParams.get('start-after') ?? ''
        const max = Number(url.searchParams.get('max-keys') ?? 1000)
        const all = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && k > after)
          .sort()
        const page = all.slice(0, max)
        const contents = page
          .map(
            (k) =>
              `<Contents><Key>${xmlEscape(k)}</Key><Size>${objects.get(k)!.length}</Size><ETag>"0"</ETag><LastModified>2026-11-24T00:00:00.000Z</LastModified><StorageClass>STANDARD</StorageClass></Contents>`,
          )
          .join('')
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${BUCKET}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${all.length > page.length}</IsTruncated>${contents}</ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } },
        )
      }
      if (req.method === 'PUT') {
        const failPut = failing.get(key)
        if (failPut?.on === 'PUT' && failPut.times > 0) {
          failPut.times--
          await req.arrayBuffer()
          return new Response('<Error><Code>InternalError</Code></Error>', {
            status: 500,
          })
        }
        objects.set(key, new Uint8Array(await req.arrayBuffer()))
        return new Response(null, { status: 200, headers: { etag: '"0"' } })
      }
      const body = objects.get(key)
      if (req.method === 'DELETE') {
        objects.delete(key)
        return new Response(null, { status: 204 })
      }
      if (!body)
        return new Response('<Error><Code>NoSuchKey</Code></Error>', {
          status: 404,
        })
      const headers = { 'content-length': String(body.length), etag: '"0"' }
      if (req.method === 'HEAD') return new Response(null, { headers })
      const fail = failing.get(key)
      if (fail && fail.on !== 'PUT' && fail.times > 0) {
        fail.times--
        if (fail.how === 'error')
          return new Response('<Error><Code>InternalError</Code></Error>', {
            status: 500,
          })
        if (fail.how === 'stall') return await new Promise<Response>(() => {})
        if (fail.how === 'hang')
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(body.slice(0, Math.floor(body.length / 2)))
              },
            }),
            { headers },
          )
        if (fail.how === 'swap')
          return new Response(new Uint8Array(body.length).fill(7), { headers })
        const half = body.slice(0, Math.floor(body.length / 2))
        return new Response(half, {
          headers: { 'content-length': String(half.length), etag: '"0"' },
        })
      }
      return new Response(body, { headers })
    },
  })
  const endpoint = `http://127.0.0.1:${server.port}`
  s3 = new S3Client({
    accessKeyId: 'test',
    secretAccessKey: 'test',
    endpoint,
    bucket: BUCKET,
    region: 'auto',
  })
  env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    STAGING_R2_ENDPOINT: endpoint,
    STAGING_AWS_ACCESS_KEY_ID: 'test',
    STAGING_AWS_SECRET_ACCESS_KEY: 'test',
    STAGING_R2_BUCKET: BUCKET,
  }
  mkdirSync(tmpRoot, { recursive: true })
})

afterAll(() => server.stop(true))
beforeEach(() => {
  objects.clear()
  failing.clear()
  // No waiting between retries in tests, and a short limit per attempt.
  RETRY_DELAYS_MS.splice(0, RETRY_DELAYS_MS.length, 0, 0, 0)
  ATTEMPT.minMs = 1_000
})

/** Every file under `dir`, relative. */
function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(dir, join(f.parentPath, f.name)))
    .sort()
}

describe('stalls, wrong bytes, uploads and the manifest', () => {
  test('a download that stalls is given up after its limit and retried', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/u/vm-x64/')
    failing.set('staging/u/vm-x64/linux-x64/vmlinux.gz', {
      times: 1,
      how: 'stall',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    const started = Date.now()
    await fetchStaged(s3, 'staging/u/vm-x64/', dest)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(await sha256(join(dest, 'linux-x64', 'vmlinux.gz'))).toBe(
      await sha256(join(src, 'linux-x64', 'vmlinux.gz')),
    )
  })

  test('the right length of wrong bytes fails at once, with nothing left behind', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/v/vm-x64/')
    failing.set('staging/v/vm-x64/linux-x64/vmlinux.gz', {
      times: 99,
      how: 'swap',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    const err = await fetchStaged(s3, 'staging/v/vm-x64/', dest).catch(
      (e: Error) => e,
    )
    expect((err as Error).message).toContain("doesn't match what was staged")
    expect((err as Error).message).not.toContain('attempts')
    expect(failing.get('staging/v/vm-x64/linux-x64/vmlinux.gz')!.times).toBe(98)
    expect(filesIn(dest).filter((f) => f.includes('vmlinux'))).toEqual([])
  })

  test('a cut download leaves no .part file, and the real file only once it matches', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/w/vm-x64/')
    failing.set('staging/w/vm-x64/linux-x64/vmlinux.gz', {
      times: 99,
      how: 'cut',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    await fetchStaged(s3, 'staging/w/vm-x64/', dest).catch(() => {})
    expect(filesIn(dest).filter((f) => f.includes('vmlinux'))).toEqual([])
  })

  test('a failed upload is retried', async () => {
    const src = buildOutput()
    failing.set('staging/x/vm-x64/linux-x64/rootfs.ext4.gz', {
      times: 2,
      how: 'error',
      on: 'PUT',
    })
    await stage(s3, src, 'staging/x/vm-x64/')
    expect(objects.has('staging/x/vm-x64/linux-x64/rootfs.ext4.gz')).toBe(true)
  })

  test('reading files.json is retried', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/y/vm-x64/')
    failing.set(`staging/y/vm-x64/${MANIFEST}`, { times: 2, how: 'error' })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    await fetchStaged(s3, 'staging/y/vm-x64/', dest)
    expect(filesIn(dest)).toHaveLength(3)
  })
})

describe('a staged file that fails to come down at first', () => {
  test('a cut-short download is retried, and only matching bytes are kept', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/r/vm-x64/')
    failing.set('staging/r/vm-x64/linux-x64/vmlinux.gz', {
      times: 2,
      how: 'cut',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    await fetchStaged(s3, 'staging/r/vm-x64/', dest)
    expect(readFileSync(join(dest, 'linux-x64', 'vmlinux.gz'))).toEqual(
      readFileSync(join(src, 'linux-x64', 'vmlinux.gz')),
    )
    expect(failing.get('staging/r/vm-x64/linux-x64/vmlinux.gz')!.times).toBe(0)
  })

  test('a server error is retried too', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/s/vm-x64/')
    failing.set('staging/s/vm-x64/linux-x64/rootfs.ext4.gz', {
      times: 3,
      how: 'error',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    await fetchStaged(s3, 'staging/s/vm-x64/', dest)
    expect(await sha256(join(dest, 'linux-x64', 'rootfs.ext4.gz'))).toBe(
      await sha256(join(src, 'linux-x64', 'rootfs.ext4.gz')),
    )
  })

  test('one that never comes down whole fails after every attempt, saying which file and why', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/t/vm-x64/')
    failing.set('staging/t/vm-x64/linux-x64/vmlinux.gz', {
      times: 99,
      how: 'cut',
    })
    const dest = mkdtempSync(join(tmpRoot, 'r2-fetch-'))
    const err = await fetchStaged(s3, 'staging/t/vm-x64/', dest).catch(
      (e: Error) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain(
      'fetching staging/t/vm-x64/linux-x64/vmlinux.gz',
    )
    expect((err as Error).message).toContain("doesn't match what was staged")
    expect((err as Error).message).toContain(
      `after ${RETRY_DELAYS_MS.length + 1} attempts`,
    )
  })

  test('an error is explained in full, not just its message', () => {
    const e = Object.assign(new Error('an unexpected error has occurred'), {
      code: 'ERR_S3_UNKNOWN',
      status: 500,
      cause: new Error('socket hang up'),
    })
    expect(explain(e)).toBe(
      'Error: an unexpected error has occurred; code=ERR_S3_UNKNOWN; status=500; cause: Error: socket hang up',
    )
  })
})

/** A build job's out/ folder: nested files, one of them binary. */
function buildOutput(): string {
  const dir = mkdtempSync(join(tmpRoot, 'r2-test-'))
  mkdirSync(join(dir, 'linux-x64'), { recursive: true })
  mkdirSync(join(dir, 'darwin-arm64'), { recursive: true })
  writeFileSync(
    join(dir, 'linux-x64', 'vmlinux.gz'),
    crypto.getRandomValues(new Uint8Array(70_000)),
  )
  writeFileSync(
    join(dir, 'linux-x64', 'rootfs.ext4.gz'),
    crypto.getRandomValues(new Uint8Array(4_096)),
  )
  writeFileSync(join(dir, 'darwin-arm64', 'mirab-vz.gz'), 'vz helper\n')
  return dir
}

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(['bun', join(import.meta.dir, 'r2.ts'), ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out =
    (await new Response(p.stdout).text()) +
    (await new Response(p.stderr).text())
  return { code: await p.exited, out }
}

describe('stage, fetch, clean', () => {
  test('fetch gives back the same bytes stage uploaded, and files.json records them', async () => {
    const src = buildOutput()
    const staged = await stage(s3, src, 'staging/1/vm-x64/')
    expect(staged.map((f) => f.path)).toEqual([
      'darwin-arm64/mirab-vz.gz',
      'linux-x64/rootfs.ext4.gz',
      'linux-x64/vmlinux.gz',
    ])
    const manifest = JSON.parse(
      new TextDecoder().decode(objects.get(`staging/1/vm-x64/${MANIFEST}`)!),
    ) as StagedFile[]
    expect(manifest).toEqual(staged)
    for (const f of staged)
      expect(f.sha256).toBe(await sha256(join(src, f.path)))

    const dest = mkdtempSync(join(tmpRoot, 'r2-test-'))
    await fetchStaged(s3, 'staging/1/vm-x64/', dest)
    for (const f of staged)
      expect(readFileSync(join(dest, f.path))).toEqual(
        readFileSync(join(src, f.path)),
      )
  })

  test('fetch refuses a staged file whose bytes changed', async () => {
    await stage(s3, buildOutput(), 'staging/2/vm-x64/')
    const key = 'staging/2/vm-x64/linux-x64/vmlinux.gz'
    const bytes = objects.get(key)!.slice()
    bytes[100] ^= 0xff // same size, one byte flipped
    objects.set(key, bytes)
    const dest = mkdtempSync(join(tmpRoot, 'r2-test-'))
    await expect(fetchStaged(s3, 'staging/2/vm-x64/', dest)).rejects.toThrow(
      /linux-x64\/vmlinux\.gz doesn't match what was staged/,
    )
  })

  test('fetch refuses a missing manifest and a missing listed file, and ignores unlisted leftovers', async () => {
    const dest = mkdtempSync(join(tmpRoot, 'r2-test-'))
    await expect(
      fetchStaged(s3, 'staging/3/vz-darwin-x64/', dest),
    ).rejects.toThrow(/nothing was staged/)

    await stage(s3, buildOutput(), 'staging/3/vz-darwin-x64/')
    objects.set(
      'staging/3/vz-darwin-x64/old-attempt.gz',
      new Uint8Array([1, 2, 3]),
    )
    const got = await fetchStaged(s3, 'staging/3/vz-darwin-x64/', dest)
    expect(got.map((f) => f.path)).not.toContain('old-attempt.gz')
    expect(Bun.file(join(dest, 'old-attempt.gz')).size).toBe(0)

    objects.delete('staging/3/vz-darwin-x64/linux-x64/rootfs.ext4.gz')
    await expect(
      fetchStaged(s3, 'staging/3/vz-darwin-x64/', dest),
    ).rejects.toThrow(/listed in files\.json but isn't there/)
  })

  test('clean removes the run prefix and nothing outside it', async () => {
    await stage(s3, buildOutput(), 'staging/4/vm-x64/')
    await stage(s3, buildOutput(), 'staging/4/vm-arm64/')
    await stage(s3, buildOutput(), 'staging/40/vm-x64/')
    objects.set('0.2.2-canary-13ce444/release.json', new Uint8Array([123, 125]))
    expect(await clean(s3, 'staging/4/')).toBe(8)
    expect(
      [...objects.keys()].filter((k) => k.startsWith('staging/4/')),
    ).toEqual([])
    expect(
      [...objects.keys()].filter((k) => k.startsWith('staging/40/')).length,
    ).toBe(4)
    expect(objects.has('0.2.2-canary-13ce444/release.json')).toBe(true)
  })

  test('prefixes are relative and end with /', async () => {
    await expect(stage(s3, buildOutput(), 'staging/5')).rejects.toThrow(
      /ends with \//,
    )
    await expect(clean(s3, '/staging/')).rejects.toThrow(/relative/)
    await expect(clean(s3, 'staging/../')).rejects.toThrow(/relative/)
  })
})

describe('the CLI, as release.yml runs it', () => {
  test('stage then fetch exits 0 with the same bytes; a corrupted file makes fetch exit 1', async () => {
    const src = buildOutput()
    const dest = mkdtempSync(join(tmpRoot, 'r2-test-'))
    const staged = await cli('stage', src, 'staging/6/mirab-linux-x64/')
    expect(staged.code).toBe(0)
    const fetched = await cli('fetch', 'staging/6/mirab-linux-x64/', dest)
    expect(fetched.code).toBe(0)
    expect(readFileSync(join(dest, 'linux-x64/vmlinux.gz'))).toEqual(
      readFileSync(join(src, 'linux-x64/vmlinux.gz')),
    )

    const key = 'staging/6/mirab-linux-x64/darwin-arm64/mirab-vz.gz'
    objects.set(key, new TextEncoder().encode('not the vz helper\n'))
    const refused = await cli(
      'fetch',
      'staging/6/mirab-linux-x64/',
      mkdtempSync(join(tmpRoot, 'r2-test-')),
    )
    expect(refused.code).toBe(1)
    expect(refused.out).toContain(
      "darwin-arm64/mirab-vz.gz doesn't match what was staged",
    )

    const cleaned = await cli('clean', 'staging/6/')
    expect(cleaned.code).toBe(0)
    expect(objects.size).toBe(0)
  })

  test('the CLI exits once fetch succeeds, though a transfer it gave up on is still open', async () => {
    const src = buildOutput()
    await stage(s3, src, 'staging/8/vm-x64/')
    // The first GET sends half its bytes and then nothing: the attempt is
    // given up after its limit, the retry succeeds, and the first transfer
    // is still open, waiting for the rest.
    failing.set('staging/8/vm-x64/linux-x64/vmlinux.gz', {
      times: 1,
      how: 'hang',
    })
    // r2.ts's own cli(), with its limits shortened as beforeEach shortens
    // this process's (a separate process has its own copy of them).
    const entry = join(mkdtempSync(join(tmpRoot, 'r2-entry-')), 'fast.ts')
    writeFileSync(
      entry,
      `import { ATTEMPT, RETRY_DELAYS_MS, cli } from ${JSON.stringify(join(import.meta.dir, 'r2.ts'))}\n` +
        'ATTEMPT.minMs = 1_000\nRETRY_DELAYS_MS.splice(0, RETRY_DELAYS_MS.length, 0, 0, 0)\n' +
        'await cli(process.argv.slice(2))\n',
    )
    const dest = mkdtempSync(join(tmpRoot, 'r2-test-'))
    const p = Bun.spawn(['bun', entry, 'fetch', 'staging/8/vm-x64/', dest], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const code = await Promise.race([
      p.exited,
      Bun.sleep(15_000).then(() => 'still running' as const),
    ])
    if (code === 'still running') p.kill()
    expect(code).toBe(0)
    expect(await new Response(p.stderr).text()).toContain('retrying')
    expect(readFileSync(join(dest, 'linux-x64/vmlinux.gz'))).toEqual(
      readFileSync(join(src, 'linux-x64/vmlinux.gz')),
    )
  }, 30_000)

  test('only the STAGING_ keys count: the release keys alone exit 1, naming what is missing', async () => {
    // What the publish job has at job level: the mirab-releases keys. They
    // must never be used to reach staging.
    const objectsBefore = objects.size
    const p = Bun.spawn(
      [
        'bun',
        join(import.meta.dir, 'r2.ts'),
        'stage',
        buildOutput(),
        'staging/7/',
      ],
      {
        env: {
          PATH: env.PATH,
          R2_ENDPOINT: env.STAGING_R2_ENDPOINT,
          AWS_ACCESS_KEY_ID: 'release',
          AWS_SECRET_ACCESS_KEY: 'release',
          R2_BUCKET_RELEASES: 'mirab-releases',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const err = await new Response(p.stderr).text()
    expect(await p.exited).toBe(1)
    expect(err).toContain("STAGING_AWS_ACCESS_KEY_ID isn't set")
    expect(objects.size).toBe(objectsBefore)
  })
})
