// scripts/check-updates.ts against a local stand-in HTTP server:
// covers no update + conditional 304 caching, updates (GitHub, Claude, Node,
// kernel, APT InRelease, npm, PyPI), download-and-hash fallback, upstream
// errors (skipped & reported), digest mismatches (rejected & reported), and
// the single-PR-per-lane matcher.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  USER_AGENT,
  applyUpdates,
  checkUpdates,
  findLanePr,
  formatPrBody,
  formatPrTitle,
  type HttpCache,
} from './check-updates'
import type { GuestComponents } from './guest-components'

const ROOT = join(import.meta.dir, '..')
const tmpRoot = join(ROOT, '.tmp')

function sha256Hex(content: string | Uint8Array): string {
  const h = new Bun.CryptoHasher('sha256')
  h.update(content)
  return h.digest('hex')
}

function sha512Base64(content: string | Uint8Array): string {
  const h = new Bun.CryptoHasher('sha512')
  h.update(content)
  return h.digest('base64')
}

function sha1Hex(content: string | Uint8Array): string {
  const h = new Bun.CryptoHasher('sha1')
  h.update(content)
  return h.digest('hex')
}

interface RecordedRequest {
  path: string
  userAgent: string | null
  auth: string | null
  ifNoneMatch: string | null
  ifModifiedSince: string | null
}

type RouteHandler = (req: Request) => Response | Promise<Response>

let server: ReturnType<typeof Bun.serve>
let baseUrl: string
const routes = new Map<string, RouteHandler>()
const requests: RecordedRequest[] = []

beforeAll(() => {
  mkdirSync(tmpRoot, { recursive: true })
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      requests.push({
        path: url.pathname,
        userAgent: req.headers.get('user-agent'),
        auth: req.headers.get('authorization'),
        ifNoneMatch: req.headers.get('if-none-match'),
        ifModifiedSince: req.headers.get('if-modified-since'),
      })
      const handler = routes.get(url.pathname)
      if (!handler) return new Response('Not Found', { status: 404 })
      return handler(req)
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

beforeEach(() => {
  routes.clear()
  requests.length = 0
})

function makeHourlyInventory(): GuestComponents {
  return {
    schemaVersion: 1,
    components: [
      {
        id: 'bun',
        name: 'Bun',
        kind: 'runtime',
        version: '1.4.3',
        sha256: {
          x64: '1'.repeat(64),
          arm64: '2'.repeat(64),
        },
        license: 'MIT',
        releaseUrl: 'https://github.com/oven-sh/bun/releases',
        repositoryUrl: 'https://github.com/oven-sh/bun',
        lane: 'hourly',
        upstream: {
          type: 'github-release',
          repo: 'oven-sh/bun',
          apiBaseUrl: baseUrl,
          tagPrefix: 'bun-v',
          assets: {
            x64: 'bun-linux-x64.zip',
            arm64: 'bun-linux-aarch64.zip',
          },
          checksumAsset: 'SHASUMS256.txt',
        },
      },
      {
        id: 'claude',
        name: 'Claude Code',
        kind: 'program',
        version: '2.1.310',
        sha256: {
          x64: '3'.repeat(64),
          arm64: '4'.repeat(64),
        },
        license: 'LicenseRef-Anthropic-Commercial',
        releaseUrl:
          'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md',
        repositoryUrl: null,
        lane: 'hourly',
        upstream: {
          type: 'claude-manifest',
          baseUrl: `${baseUrl}/claude-releases`,
          platforms: {
            x64: 'linux-x64',
            arm64: 'linux-arm64',
          },
        },
      },
    ],
  }
}

describe('check-updates against stand-in server', () => {
  test('no update: sends User-Agent, GITHUB_TOKEN, makes 1 request per source, and uses 304 on repeat', async () => {
    const bunEtag = '"bun-1.4.3"'
    const claudeLastMod = 'Wed, 02 Dec 2026 07:00:00 GMT'

    routes.set('/repos/oven-sh/bun/releases/latest', (req) => {
      if (req.headers.get('if-none-match') === bunEtag) {
        return new Response(null, { status: 304 })
      }
      return Response.json(
        { tag_name: 'bun-v1.4.3', assets: [] },
        { headers: { etag: bunEtag } },
      )
    })
    routes.set('/claude-releases/latest', (req) => {
      if (req.headers.get('if-modified-since') === claudeLastMod) {
        return new Response(null, { status: 304 })
      }
      return new Response('2.1.310\n', {
        headers: { 'last-modified': claudeLastMod },
      })
    })

    const inv = makeHourlyInventory()
    const first = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      githubToken: 'ghs_test_token',
    })
    expect(first.updates).toEqual([])
    expect(first.errors).toEqual([])
    expect(first.upToDate).toEqual(['bun', 'claude'])
    expect(requests.length).toBe(2)
    for (const r of requests) {
      expect(r.userAgent).toBe(USER_AGENT)
    }
    expect(requests[0]!.auth).toBe('Bearer ghs_test_token')
    expect(requests[1]!.auth).toBeNull()

    // Second run with persisted cache sends conditional headers and gets 304.
    requests.length = 0
    const second = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      cache: first.cache,
      githubToken: 'ghs_test_token',
    })
    expect(second.updates).toEqual([])
    expect(second.errors).toEqual([])
    expect(requests.length).toBe(2)
    expect(requests[0]!.ifNoneMatch).toBe(bunEtag)
    expect(requests[1]!.ifModifiedSince).toBe(claudeLastMod)
  })

  test('detects updates, records upstream digests, and applies them to components.json', async () => {
    const bunX64 = 'a'.repeat(64)
    const bunArm64 = 'b'.repeat(64)
    const claudeX64 = 'c'.repeat(64)
    const claudeArm64 = 'd'.repeat(64)

    routes.set('/repos/oven-sh/bun/releases/latest', () =>
      Response.json({
        tag_name: 'bun-v1.4.5',
        assets: [
          {
            name: 'bun-linux-x64.zip',
            browser_download_url: `${baseUrl}/dl/bun-x64.zip`,
            digest: `sha256:${bunX64}`,
          },
          {
            name: 'bun-linux-aarch64.zip',
            browser_download_url: `${baseUrl}/dl/bun-arm64.zip`,
            digest: `sha256:${bunArm64}`,
          },
          {
            name: 'SHASUMS256.txt',
            browser_download_url: `${baseUrl}/dl/SHASUMS256.txt`,
          },
        ],
      }),
    )
    routes.set(
      '/dl/SHASUMS256.txt',
      () =>
        new Response(
          `${bunX64}  bun-linux-x64.zip\n${bunArm64}  bun-linux-aarch64.zip\n`,
        ),
    )
    routes.set('/claude-releases/latest', () => new Response('2.1.334\n'))
    routes.set('/claude-releases/2.1.334/manifest.json', () =>
      Response.json({
        version: '2.1.334',
        platforms: {
          'linux-x64': { binary: 'claude', checksum: claudeX64 },
          'linux-arm64': { binary: 'claude', checksum: claudeArm64 },
        },
      }),
    )

    const inv = makeHourlyInventory()
    const res = await checkUpdates({ lane: 'hourly', inventory: inv })
    expect(res.errors).toEqual([])
    expect(res.updates.length).toBe(2)
    expect(res.updates[0]).toMatchObject({
      id: 'bun',
      fromVersion: '1.4.3',
      toVersion: '1.4.5',
      sha256: { x64: bunX64, arm64: bunArm64 },
      digestSource: 'upstream',
    })
    expect(res.updates[1]).toMatchObject({
      id: 'claude',
      fromVersion: '2.1.310',
      toVersion: '2.1.334',
      sha256: { x64: claudeX64, arm64: claudeArm64 },
      digestSource: 'upstream',
    })

    const next = applyUpdates(inv, res.updates)
    expect(next.components.find((c) => c.id === 'bun')!.version).toBe('1.4.5')
    expect(next.components.find((c) => c.id === 'claude')!.version).toBe(
      '2.1.334',
    )
    expect(formatPrTitle(res.updates.map((u) => u.id))).toBe(
      'Guest: update bun, claude',
    )
    expect(formatPrBody('hourly', res.updates, res.errors)).toContain(
      'Refs addiscorp/aps#29',
    )
  })

  test('downloads and hashes when upstream publishes no digest, and reports it', async () => {
    const x64Bytes = 'bun-x64-binary-payload'
    const arm64Bytes = 'bun-arm64-binary-payload'

    routes.set('/repos/oven-sh/bun/releases/latest', () =>
      Response.json({
        tag_name: 'bun-v1.4.6',
        assets: [
          {
            name: 'bun-linux-x64.zip',
            browser_download_url: `${baseUrl}/dl/bun-x64.zip`,
          },
          {
            name: 'bun-linux-aarch64.zip',
            browser_download_url: `${baseUrl}/dl/bun-arm64.zip`,
          },
        ],
      }),
    )
    routes.set('/dl/bun-x64.zip', () => new Response(x64Bytes))
    routes.set('/dl/bun-arm64.zip', () => new Response(arm64Bytes))
    routes.set('/claude-releases/latest', () => new Response('2.1.310'))

    const res = await checkUpdates({
      lane: 'hourly',
      inventory: makeHourlyInventory(),
    })
    expect(res.errors).toEqual([])
    expect(res.updates.length).toBe(1)
    expect(res.updates[0]!.digestSource).toBe('downloaded')
    expect(res.updates[0]!.sha256).toEqual({
      x64: sha256Hex(x64Bytes),
      arm64: sha256Hex(arm64Bytes),
    })
    expect(res.updates[0]!.digestNotes.length).toBe(2)
    expect(formatPrBody('hourly', res.updates, res.errors)).toContain(
      'downloaded & hashed locally',
    )
  })

  test('upstream error: skips and reports the failed source while proposing nothing for it', async () => {
    const claudeX64 = 'e'.repeat(64)
    const claudeArm64 = 'f'.repeat(64)

    routes.set(
      '/repos/oven-sh/bun/releases/latest',
      () => new Response('Service Unavailable', { status: 503 }),
    )
    routes.set('/claude-releases/latest', () => new Response('2.1.335'))
    routes.set('/claude-releases/2.1.335/manifest.json', () =>
      Response.json({
        version: '2.1.335',
        platforms: {
          'linux-x64': { binary: 'claude', checksum: claudeX64 },
          'linux-arm64': { binary: 'claude', checksum: claudeArm64 },
        },
      }),
    )

    const inv = makeHourlyInventory()
    const res = await checkUpdates({ lane: 'hourly', inventory: inv })
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0]).toMatchObject({
      id: 'bun',
      kind: 'upstream-error',
    })
    expect(res.errors[0]!.reason).toContain('HTTP 503')
    // Nothing proposed for bun, while claude still updates cleanly.
    expect(res.updates.map((u) => u.id)).toEqual(['claude'])
    const next = applyUpdates(inv, res.updates)
    expect(next.components.find((c) => c.id === 'bun')!.version).toBe('1.4.3')
    expect(next.components.find((c) => c.id === 'claude')!.version).toBe(
      '2.1.335',
    )
    expect(formatPrBody('hourly', res.updates, res.errors)).toContain(
      'Skipped sources (errors)',
    )
  })

  test('digest mismatch: rejects conflicting digests and proposes nothing for that component', async () => {
    const apiX64 = 'a'.repeat(64)
    const fileX64 = '9'.repeat(64) // disagrees with GitHub asset digest
    const arm64 = 'b'.repeat(64)

    routes.set('/repos/oven-sh/bun/releases/latest', () =>
      Response.json({
        tag_name: 'bun-v1.4.7',
        assets: [
          {
            name: 'bun-linux-x64.zip',
            browser_download_url: `${baseUrl}/dl/bun-x64.zip`,
            digest: `sha256:${apiX64}`,
          },
          {
            name: 'bun-linux-aarch64.zip',
            browser_download_url: `${baseUrl}/dl/bun-arm64.zip`,
            digest: `sha256:${arm64}`,
          },
          {
            name: 'SHASUMS256.txt',
            browser_download_url: `${baseUrl}/dl/SHASUMS256.txt`,
          },
        ],
      }),
    )
    routes.set(
      '/dl/SHASUMS256.txt',
      () =>
        new Response(
          `${fileX64}  bun-linux-x64.zip\n${arm64}  bun-linux-aarch64.zip\n`,
        ),
    )
    // Also check Claude manifest version mismatch.
    routes.set('/claude-releases/latest', () => new Response('2.1.340'))
    routes.set('/claude-releases/2.1.340/manifest.json', () =>
      Response.json({
        version: '2.1.339',
        platforms: {
          'linux-x64': { binary: 'claude', checksum: 'c'.repeat(64) },
          'linux-arm64': { binary: 'claude', checksum: 'd'.repeat(64) },
        },
      }),
    )

    const res = await checkUpdates({
      lane: 'hourly',
      inventory: makeHourlyInventory(),
    })
    expect(res.updates).toEqual([])
    expect(res.errors).toHaveLength(2)
    expect(res.errors[0]).toMatchObject({
      id: 'bun',
      kind: 'digest-mismatch',
    })
    expect(res.errors[1]).toMatchObject({
      id: 'claude',
      kind: 'digest-mismatch',
    })
  })

  test('daily lane: handles APT InRelease, kernel.org, Node dist, npm (with mismatch check), PyPI, and skips local', async () => {
    const newAptX64 = '1'.repeat(64)
    const newAptArm64 = '2'.repeat(64)
    const newKernelSha = '3'.repeat(64)
    const newNodeX64 = '4'.repeat(64)
    const newNodeArm64 = '5'.repeat(64)
    const npmTarball = 'fake-npm-tarball-bytes'
    const pypiSha = '6'.repeat(64)

    routes.set(
      '/apt/InRelease',
      () =>
        new Response(
          [
            'Origin: Ubuntu',
            'Date: Thu, 03 Dec 2026 09:00:00 UTC',
            'SHA256:',
            ` ${newAptX64} 1500000 main/binary-amd64/Packages.xz`,
            ` ${newAptArm64} 1570000 main/binary-arm64/Packages.xz`,
          ].join('\n'),
        ),
    )
    routes.set('/kernel/releases.json', () =>
      Response.json({
        releases: [
          { version: '6.14.1' },
          { version: '6.12.113' },
          { version: '6.12.112' },
        ],
      }),
    )
    routes.set(
      '/kernel/sha256sums.asc',
      () => new Response(`${newKernelSha}  linux-6.12.113.tar.xz\n`),
    )
    routes.set('/node/index.json', () =>
      Response.json([{ version: 'v25.1.0' }, { version: 'v24.22.0' }]),
    )
    routes.set(
      '/node/v24.22.0/SHASUMS256.txt',
      () =>
        new Response(
          `${newNodeX64}  node-v24.22.0-linux-x64.tar.xz\n${newNodeArm64}  node-v24.22.0-linux-arm64.tar.xz\n`,
        ),
    )
    routes.set('/npm/example-tool/latest', () =>
      Response.json({
        version: '1.2.0',
        dist: {
          tarball: `${baseUrl}/npm/example-tool-1.2.0.tgz`,
          integrity: `sha512-${sha512Base64(npmTarball)}`,
          shasum: sha1Hex(npmTarball),
        },
      }),
    )
    routes.set('/npm/example-tool-1.2.0.tgz', () => new Response(npmTarball))
    routes.set('/npm/bad-tool/latest', () =>
      Response.json({
        version: '2.0.0',
        dist: {
          tarball: `${baseUrl}/npm/bad-tool-2.0.0.tgz`,
          integrity: `sha512-${sha512Base64('expected-bytes')}`,
        },
      }),
    )
    routes.set('/npm/bad-tool-2.0.0.tgz', () => new Response('tampered-bytes'))
    routes.set('/pypi/example-py/json', () =>
      Response.json({
        info: { version: '0.9.1' },
        urls: [
          {
            filename: 'example_py-0.9.1.tar.gz',
            packagetype: 'sdist',
            url: `${baseUrl}/pypi/example_py-0.9.1.tar.gz`,
            digests: { sha256: pypiSha },
          },
        ],
      }),
    )

    const inv: GuestComponents = {
      schemaVersion: 1,
      components: [
        {
          id: 'ubuntu',
          name: 'Ubuntu',
          kind: 'base-os',
          version: '24.04',
          image: 'ubuntu:24.04',
          packages: ['ca-certificates'],
          indexSnapshot: {
            date: '2026-12-02T07:20:41Z',
            sha256: { x64: '0'.repeat(64), arm64: '0'.repeat(64) },
          },
          license: 'NOASSERTION',
          releaseUrl: 'https://releases.ubuntu.com/24.04/',
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'apt-index',
            url: `${baseUrl}/apt/InRelease`,
            entries: {
              x64: 'main/binary-amd64/Packages.xz',
              arm64: 'main/binary-arm64/Packages.xz',
            },
          },
        },
        {
          id: 'linux',
          name: 'Linux kernel',
          kind: 'kernel',
          version: '6.12.112',
          sha256: { source: '0'.repeat(64) },
          license: 'GPL-2.0-only',
          releaseUrl: 'https://www.kernel.org/',
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'kernel-org',
            url: `${baseUrl}/kernel/releases.json`,
            series: '6.12',
            checksumUrl: `${baseUrl}/kernel/sha256sums.asc`,
            assetTemplate: 'linux-{version}.tar.xz',
          },
        },
        {
          id: 'mirab-guest-agent',
          name: 'mirab-guest-agent',
          kind: 'guest-agent',
          version: '0.2.3',
          license: 'MIT',
          releaseUrl: null,
          repositoryUrl: null,
          lane: 'daily',
          upstream: { type: 'local', manifest: 'guest-agent/Cargo.toml' },
        },
        {
          id: 'node',
          name: 'Node.js',
          kind: 'runtime',
          version: '24.21.0',
          sha256: { x64: '0'.repeat(64), arm64: '0'.repeat(64) },
          license: 'MIT',
          releaseUrl: 'https://nodejs.org/en/download',
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'nodejs-dist',
            url: `${baseUrl}/node/index.json`,
            major: 24,
            checksumUrlTemplate: `${baseUrl}/node/v{version}/SHASUMS256.txt`,
            assets: {
              x64: 'node-v{version}-linux-x64.tar.xz',
              arm64: 'node-v{version}-linux-arm64.tar.xz',
            },
          },
        },
        {
          id: 'example-npm',
          name: 'Example npm tool',
          kind: 'program',
          version: '1.0.0',
          sha256: { tarball: '0'.repeat(64) },
          license: 'MIT',
          releaseUrl: null,
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'npm',
            package: 'example-tool',
            registryUrl: `${baseUrl}/npm`,
          },
        },
        {
          id: 'bad-npm',
          name: 'Bad npm tool',
          kind: 'program',
          version: '1.0.0',
          sha256: { tarball: '0'.repeat(64) },
          license: 'MIT',
          releaseUrl: null,
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'npm',
            package: 'bad-tool',
            registryUrl: `${baseUrl}/npm`,
          },
        },
        {
          id: 'example-py',
          name: 'Example PyPI tool',
          kind: 'program',
          version: '0.9.0',
          sha256: { source: '0'.repeat(64) },
          license: 'Apache-2.0',
          releaseUrl: null,
          repositoryUrl: null,
          lane: 'daily',
          upstream: {
            type: 'pypi',
            package: 'example-py',
            baseUrl,
          },
        },
      ],
    }

    const res = await checkUpdates({ lane: 'daily', inventory: inv })
    expect(res.skippedLocal).toEqual(['mirab-guest-agent'])
    expect(res.updates.map((u) => u.id)).toEqual([
      'ubuntu',
      'linux',
      'node',
      'example-npm',
      'example-py',
    ])
    expect(res.updates.find((u) => u.id === 'example-npm')!.sha256).toEqual({
      tarball: sha256Hex(npmTarball),
    })
    expect(res.updates.find((u) => u.id === 'example-py')!.sha256).toEqual({
      source: pypiSha,
    })
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0]).toMatchObject({
      id: 'bad-npm',
      kind: 'digest-mismatch',
    })
  })

  test('findLanePr matches only an open PR in the same lane', () => {
    const open = [
      {
        number: 111,
        title: 'Guest: update bun',
        headRefName: 'mirab-updater/guest-hourly-20261202-080000',
      },
      {
        number: 112,
        title: 'Other PR',
        headRefName: 'agy/something-else',
      },
    ]
    expect(findLanePr(open, 'hourly')?.number).toBe(111)
    expect(findLanePr(open, 'daily')).toBeUndefined()
  })

  test('CLI writes updated inventory and persists conditional-request cache', async () => {
    const bunX64 = '7'.repeat(64)
    const bunArm64 = '8'.repeat(64)
    routes.set('/repos/oven-sh/bun/releases/latest', () =>
      Response.json(
        {
          tag_name: 'bun-v1.4.9',
          assets: [
            {
              name: 'bun-linux-x64.zip',
              browser_download_url: `${baseUrl}/dl/x64`,
              digest: `sha256:${bunX64}`,
            },
            {
              name: 'bun-linux-aarch64.zip',
              browser_download_url: `${baseUrl}/dl/arm64`,
              digest: `sha256:${bunArm64}`,
            },
          ],
        },
        { headers: { etag: '"cli-etag-1"' } },
      ),
    )
    routes.set('/claude-releases/latest', () => new Response('2.1.310'))

    const dir = mkdtempSync(join(tmpRoot, 'check-cli-'))
    const invPath = join(dir, 'components.json')
    const cachePath = join(dir, 'cache.json')
    writeFileSync(invPath, JSON.stringify(makeHourlyInventory(), null, 2))

    const proc = Bun.spawn(
      [
        'bun',
        join(import.meta.dir, 'check-updates.ts'),
        '--lane',
        'hourly',
        '--inventory',
        invPath,
        '--cache',
        cachePath,
        '--write',
        '--json',
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const stdout = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    const parsed = JSON.parse(stdout)
    expect(parsed.updates.map((u: { id: string }) => u.id)).toEqual(['bun'])

    const updatedInv = JSON.parse(
      readFileSync(invPath, 'utf8'),
    ) as GuestComponents
    expect(updatedInv.components.find((c) => c.id === 'bun')!.version).toBe(
      '1.4.9',
    )
    const savedCache = JSON.parse(readFileSync(cachePath, 'utf8')) as HttpCache
    expect(
      savedCache[`${baseUrl}/repos/oven-sh/bun/releases/latest`]?.etag,
    ).toBe('"cli-etag-1"')
  })
})
