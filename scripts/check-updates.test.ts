import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { changelogProblem } from './changelog'
import {
  applyUpdates,
  buildSafeSavedCache,
  checkUpdates,
  combinePendingAndNewUpdates,
  compareVersions,
  filterUpdatesCoveredByOtherLane,
  findLanePr,
  formatPrBody,
  formatPrTitle,
  formatStepSummary,
  isBotIdentity,
  isGitHubApiUrl,
  mergePrBody,
  parseCheckSummary,
  parseReleaseVersion,
  parseSha256Sums,
  syncUpdatePr,
  updateChangelog,
  USER_AGENT,
  type CheckSummary,
  type HttpCache,
} from './check-updates'
import type { GuestComponents } from './guest-components'

const ROOT = join(import.meta.dir, '..')
const tmpRoot = join(ROOT, '.tmp')

function sha256Hex(data: string | Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(data).digest('hex')
}
function sha512Base64(data: string): string {
  return new Bun.CryptoHasher('sha512').update(data).digest('base64')
}
function sha1Hex(data: string): string {
  return new Bun.CryptoHasher('sha1').update(data).digest('hex')
}

interface RecordedRequest {
  path: string
  userAgent: string | null
  authorization: string | null
  ifNoneMatch: string | null
}

let server: ReturnType<typeof Bun.serve>
let baseUrl = ''
let mode:
  | 'up-to-date'
  | 'updates'
  | 'no-digest-fallback'
  | 'missing-checksum-asset'
  | 'upstream-error'
  | 'digest-mismatch'
  | 'prerelease-and-bad-tags'
  | 'claude-manifest-503'
  | 'timeout-claude' = 'up-to-date'
let requests: RecordedRequest[] = []

const BUN_X64_BYTES = 'fake-bun-1.5.0-x64'
const BUN_ARM64_BYTES = 'fake-bun-1.5.0-arm64'
const BUN_DX64_BYTES = 'fake-bun-1.5.0-darwin-x64'
const BUN_DARM64_BYTES = 'fake-bun-1.5.0-darwin-arm64'
const CLAUDE_X64_BYTES = 'fake-claude-2.1.331-x64'
const CLAUDE_ARM64_BYTES = 'fake-claude-2.1.331-arm64'
const NPM_TARBALL_BYTES = 'fake-codex-0.42.0-tgz'
const PYPI_SDIST_BYTES = 'fake-kimi-0.9.1-tar-gz'

const BUN_X64_SHA = sha256Hex(BUN_X64_BYTES)
const BUN_ARM64_SHA = sha256Hex(BUN_ARM64_BYTES)
const BUN_DX64_SHA = sha256Hex(BUN_DX64_BYTES)
const BUN_DARM64_SHA = sha256Hex(BUN_DARM64_BYTES)
const CLAUDE_X64_SHA = sha256Hex(CLAUDE_X64_BYTES)
const CLAUDE_ARM64_SHA = sha256Hex(CLAUDE_ARM64_BYTES)
const NODE_X64_SHA = sha256Hex('fake-node-24.22.0-x64')
const NODE_ARM64_SHA = sha256Hex('fake-node-24.22.0-arm64')
const KERNEL_SHA = sha256Hex('fake-linux-6.12.115-tar-xz')
const NPM_SHA256 = sha256Hex(NPM_TARBALL_BYTES)
const PYPI_SHA256 = sha256Hex(PYPI_SDIST_BYTES)

const UBUNTU_X64_V1 = sha256Hex('ubuntu-24.04-x64-v1')
const UBUNTU_ARM64_V1 = sha256Hex('ubuntu-24.04-arm64-v1')
const UBUNTU_INDEX_V1_BODY = JSON.stringify({
  schemaVersion: 2,
  manifests: [
    {
      digest: `sha256:${UBUNTU_X64_V1}`,
      platform: { os: 'linux', architecture: 'amd64' },
    },
    {
      digest: `sha256:${UBUNTU_ARM64_V1}`,
      platform: { os: 'linux', architecture: 'arm64', variant: 'v8' },
    },
  ],
})
const UBUNTU_INDEX_V1_SHA = sha256Hex(UBUNTU_INDEX_V1_BODY)

const UBUNTU_X64_V2 = sha256Hex('ubuntu-24.04-x64-v2')
const UBUNTU_ARM64_V2 = sha256Hex('ubuntu-24.04-arm64-v2')
const UBUNTU_INDEX_V2_BODY = JSON.stringify({
  schemaVersion: 2,
  manifests: [
    {
      digest: `sha256:${UBUNTU_X64_V2}`,
      platform: { os: 'linux', architecture: 'amd64' },
    },
    {
      digest: `sha256:${UBUNTU_ARM64_V2}`,
      platform: { os: 'linux', architecture: 'arm64', variant: 'v8' },
    },
  ],
})
const UBUNTU_INDEX_V2_SHA = sha256Hex(UBUNTU_INDEX_V2_BODY)

/** Routes https://api.github.com/... to the local stand-in server in tests. */
function makeTestFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input.toString()
    if (rawUrl.startsWith('https://api.github.com/')) {
      const rewritten = `${baseUrl}/gh/${rawUrl.slice('https://api.github.com/'.length)}`
      return fetch(rewritten, init)
    }
    return fetch(input, init)
  }) as typeof fetch
}

function makeInventory(
  url: string,
  opts: { bunChecksumAsset?: string | null } = {},
): GuestComponents {
  const checksumAsset =
    opts.bunChecksumAsset === undefined
      ? 'SHASUMS256.txt'
      : opts.bunChecksumAsset
  return {
    schemaVersion: 1,
    components: [
      {
        id: 'ubuntu',
        name: 'Ubuntu',
        kind: 'base-os',
        version: '24.04',
        release: '24.04 LTS (Noble Numbat)',
        image: 'ubuntu:24.04',
        packages: ['ca-certificates', 'git'],
        sha256: {
          index: UBUNTU_INDEX_V1_SHA,
          x64: UBUNTU_X64_V1,
          arm64: UBUNTU_ARM64_V1,
        },
        license: 'NOASSERTION',
        releaseUrl: 'https://releases.ubuntu.com/24.04/',
        repositoryUrl: 'https://launchpad.net/ubuntu/noble',
        lane: 'daily',
        upstream: {
          type: 'oci-image',
          registry: `${url}/oci`,
          tokenUrl: `${url}/oci/token`,
          repository: 'library/ubuntu',
          tag: '24.04',
        },
      },
      {
        id: 'linux',
        name: 'Linux kernel',
        kind: 'kernel',
        version: '6.12.112',
        sha256: { source: '3'.repeat(64) },
        license: 'GPL-2.0-only',
        releaseUrl: 'https://www.kernel.org/',
        repositoryUrl:
          'https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git',
        lane: 'daily',
        upstream: {
          type: 'kernel-org',
          url: `${url}/kernel/releases.json`,
          series: '6.12',
          checksumUrl: `${url}/kernel/sha256sums.asc`,
          assetTemplate: 'linux-{version}.tar.xz',
        },
      },
      {
        id: 'mirab-guest-agent',
        name: 'mirab-guest-agent',
        kind: 'guest-agent',
        version: '0.2.3',
        license: 'MIT',
        releaseUrl: 'https://github.com/addiscorp/mirab/releases',
        repositoryUrl: 'https://github.com/addiscorp/mirab',
        lane: 'daily',
        upstream: { type: 'local', manifest: 'guest-agent/Cargo.toml' },
      },
      {
        id: 'bun',
        name: 'Bun',
        kind: 'runtime',
        version: '1.4.3',
        sha256: {
          x64: '4'.repeat(64),
          arm64: '5'.repeat(64),
          'darwin-x64': '6'.repeat(64),
          'darwin-arm64': '7'.repeat(64),
        },
        license: 'MIT',
        releaseUrl: 'https://github.com/oven-sh/bun/releases',
        repositoryUrl: 'https://github.com/oven-sh/bun',
        lane: 'hourly',
        upstream: {
          type: 'github-release',
          repo: 'oven-sh/bun',
          tagPrefix: 'bun-v',
          assets: {
            x64: 'bun-linux-x64.zip',
            arm64: 'bun-linux-aarch64.zip',
            'darwin-x64': 'bun-darwin-x64.zip',
            'darwin-arm64': 'bun-darwin-aarch64.zip',
          },
          ...(checksumAsset ? { checksumAsset } : {}),
        },
      },
      {
        id: 'node',
        name: 'Node.js',
        kind: 'runtime',
        version: '24.21.0',
        sha256: { x64: '8'.repeat(64), arm64: '9'.repeat(64) },
        license: 'MIT',
        releaseUrl: 'https://nodejs.org/en/download',
        repositoryUrl: 'https://github.com/nodejs/node',
        lane: 'daily',
        upstream: {
          type: 'nodejs-dist',
          url: `${url}/node/index.json`,
          major: 24,
          checksumUrlTemplate: `${url}/node/v{version}/SHASUMS256.txt`,
          assets: {
            x64: 'node-v{version}-linux-x64.tar.xz',
            arm64: 'node-v{version}-linux-arm64.tar.xz',
          },
        },
      },
      {
        id: 'claude',
        name: 'Claude Code',
        kind: 'program',
        version: '2.1.310',
        sha256: { x64: 'a'.repeat(64), arm64: 'b'.repeat(64) },
        license: 'LicenseRef-Anthropic-Commercial',
        releaseUrl:
          'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md',
        repositoryUrl: null,
        lane: 'hourly',
        upstream: {
          type: 'claude-manifest',
          baseUrl: `${url}/claude`,
          channel: 'stable',
          platforms: { x64: 'linux-x64', arm64: 'linux-arm64' },
        },
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        kind: 'program',
        version: '0.41.0',
        sha256: { tarball: 'c'.repeat(64) },
        license: 'Apache-2.0',
        releaseUrl: 'https://www.npmjs.com/package/@openai/codex',
        repositoryUrl: 'https://github.com/openai/codex',
        lane: 'hourly',
        upstream: {
          type: 'npm',
          package: '@openai/codex',
          registryUrl: `${url}/npm`,
        },
      },
      {
        id: 'kimi',
        name: 'Kimi CLI',
        kind: 'program',
        version: '0.9.0',
        sha256: { source: 'd'.repeat(64) },
        license: 'Apache-2.0',
        releaseUrl: 'https://pypi.org/project/kimi-cli/',
        repositoryUrl: 'https://github.com/MoonshotAI/kimi-cli',
        lane: 'hourly',
        upstream: {
          type: 'pypi',
          package: 'kimi-cli',
          baseUrl: `${url}/pypi`,
        },
      },
    ],
  }
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url)
      requests.push({
        path: u.pathname,
        userAgent: req.headers.get('user-agent'),
        authorization: req.headers.get('authorization'),
        ifNoneMatch: req.headers.get('if-none-match'),
      })

      const json = (body: unknown, etag?: string) => {
        if (etag && req.headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304 })
        }
        return new Response(JSON.stringify(body), {
          headers: {
            'content-type': 'application/json',
            ...(etag ? { etag } : {}),
          },
        })
      }

      // GitHub Releases (Bun)
      if (u.pathname === '/gh/repos/oven-sh/bun/releases/latest') {
        if (mode === 'upstream-error') {
          return new Response('rate limited', { status: 503 })
        }
        if (mode === 'prerelease-and-bad-tags') {
          return json({ tag_name: 'canary', assets: [] }, '"bun-canary"')
        }
        if (mode === 'up-to-date') {
          return json({ tag_name: 'bun-v1.4.3', assets: [] }, '"bun-1.4.3"')
        }
        const includeDigest =
          mode !== 'no-digest-fallback' && mode !== 'missing-checksum-asset'
        const includeSumAsset =
          mode !== 'no-digest-fallback' && mode !== 'missing-checksum-asset'
        const assets = [
          {
            name: 'bun-linux-x64.zip',
            browser_download_url: `${baseUrl}/dl/bun-linux-x64.zip`,
            digest: includeDigest
              ? mode === 'digest-mismatch'
                ? `sha256:${'f'.repeat(64)}`
                : `sha256:${BUN_X64_SHA}`
              : null,
          },
          {
            name: 'bun-linux-aarch64.zip',
            browser_download_url: `${baseUrl}/dl/bun-linux-aarch64.zip`,
            digest: includeDigest ? `sha256:${BUN_ARM64_SHA}` : null,
          },
          {
            name: 'bun-darwin-x64.zip',
            browser_download_url: `${baseUrl}/dl/bun-darwin-x64.zip`,
            digest: includeDigest ? `sha256:${BUN_DX64_SHA}` : null,
          },
          {
            name: 'bun-darwin-aarch64.zip',
            browser_download_url: `${baseUrl}/dl/bun-darwin-aarch64.zip`,
            digest: includeDigest ? `sha256:${BUN_DARM64_SHA}` : null,
          },
          ...(includeSumAsset
            ? [
                {
                  name: 'SHASUMS256.txt',
                  browser_download_url: `${baseUrl}/dl/bun-SHASUMS256.txt`,
                },
              ]
            : []),
        ]
        return json({ tag_name: 'bun-v1.5.0', assets }, '"bun-1.5.0"')
      }
      if (u.pathname === '/dl/bun-SHASUMS256.txt') {
        return new Response(
          [
            `${BUN_X64_SHA}  bun-linux-x64.zip`,
            `${BUN_ARM64_SHA}  bun-linux-aarch64.zip`,
            `${BUN_DX64_SHA}  bun-darwin-x64.zip`,
            `${BUN_DARM64_SHA}  bun-darwin-aarch64.zip`,
          ].join('\n'),
        )
      }
      if (u.pathname === '/dl/bun-linux-x64.zip')
        return new Response(BUN_X64_BYTES)
      if (u.pathname === '/dl/bun-linux-aarch64.zip')
        return new Response(BUN_ARM64_BYTES)
      if (u.pathname === '/dl/bun-darwin-x64.zip')
        return new Response(BUN_DX64_BYTES)
      if (u.pathname === '/dl/bun-darwin-aarch64.zip')
        return new Response(BUN_DARM64_BYTES)

      // Claude manifest (stable channel)
      if (u.pathname === '/claude/stable') {
        if (mode === 'timeout-claude') {
          await new Promise((r) => setTimeout(r, 400))
          return new Response('2.1.331')
        }
        if (mode === 'prerelease-and-bad-tags') {
          return new Response('2.2.0-beta.1\n', {
            headers: { etag: '"claude-beta"' },
          })
        }
        const etag =
          mode === 'up-to-date' ? '"claude-2.1.310"' : '"claude-2.1.331"'
        if (req.headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304 })
        }
        return new Response(mode === 'up-to-date' ? '2.1.310\n' : '2.1.331\n', {
          headers: { etag },
        })
      }
      if (u.pathname === '/claude/2.1.331/manifest.json') {
        if (mode === 'claude-manifest-503') {
          return new Response('temporary outage', { status: 503 })
        }
        return json({
          version: '2.1.331',
          platforms: {
            'linux-x64': {
              binary: 'claude',
              checksum:
                mode === 'no-digest-fallback' ? undefined : CLAUDE_X64_SHA,
            },
            'linux-arm64': {
              binary: 'claude',
              checksum:
                mode === 'no-digest-fallback' ? undefined : CLAUDE_ARM64_SHA,
            },
          },
        })
      }
      if (u.pathname === '/claude/2.1.331/linux-x64/claude')
        return new Response(CLAUDE_X64_BYTES)
      if (u.pathname === '/claude/2.1.331/linux-arm64/claude')
        return new Response(CLAUDE_ARM64_BYTES)

      // npm (@openai/codex)
      if (u.pathname === '/npm/%40openai%2Fcodex/latest') {
        if (mode === 'prerelease-and-bad-tags') {
          return json({ version: '2.0.0-rc.1' }, '"codex-rc"')
        }
        const ver = mode === 'up-to-date' ? '0.41.0' : '0.42.0'
        return json(
          {
            version: ver,
            dist: {
              tarball: `${baseUrl}/dl/codex-${ver}.tgz`,
              integrity:
                mode === 'digest-mismatch'
                  ? 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
                  : `sha512-${sha512Base64(NPM_TARBALL_BYTES)}`,
              shasum: sha1Hex(NPM_TARBALL_BYTES),
            },
          },
          `"codex-${ver}"`,
        )
      }
      if (u.pathname === '/dl/codex-0.42.0.tgz')
        return new Response(NPM_TARBALL_BYTES)

      // PyPI (kimi-cli)
      if (u.pathname === '/pypi/pypi/kimi-cli/json') {
        if (mode === 'prerelease-and-bad-tags') {
          return json({ info: { version: '1.0rc1' }, urls: [] }, '"kimi-rc"')
        }
        const ver = mode === 'up-to-date' ? '0.9.0' : '0.9.1'
        return json(
          {
            info: { version: ver },
            urls: [
              {
                filename: `kimi_cli-${ver}.tar.gz`,
                packagetype: 'sdist',
                url: `${baseUrl}/dl/kimi-${ver}.tar.gz`,
                digests:
                  mode === 'no-digest-fallback' ? {} : { sha256: PYPI_SHA256 },
              },
            ],
          },
          `"kimi-${ver}"`,
        )
      }
      if (u.pathname === '/dl/kimi-0.9.1.tar.gz')
        return new Response(PYPI_SDIST_BYTES)

      // Node.js dist
      if (u.pathname === '/node/index.json') {
        const list =
          mode === 'up-to-date'
            ? [{ version: 'v24.21.0' }]
            : [
                { version: 'v24.22.0-rc.1' },
                { version: 'v24.22.0' },
                { version: 'v24.21.0' },
                { version: 'v25.1.0' },
              ]
        return json(list, mode === 'up-to-date' ? '"node-21"' : '"node-22"')
      }
      if (u.pathname === '/node/v24.22.0/SHASUMS256.txt') {
        return new Response(
          [
            `${NODE_X64_SHA}  node-v24.22.0-linux-x64.tar.xz`,
            `${NODE_ARM64_SHA}  node-v24.22.0-linux-arm64.tar.xz`,
          ].join('\n'),
        )
      }

      // kernel.org
      if (u.pathname === '/kernel/releases.json') {
        const releases =
          mode === 'up-to-date'
            ? [{ version: '6.12.112' }]
            : [
                { version: '6.12.116-rc1' },
                { version: '6.12.115' },
                { version: '6.12.112' },
                { version: '6.14.2' },
              ]
        return json({ releases }, mode === 'up-to-date' ? '"k-112"' : '"k-115"')
      }
      if (u.pathname === '/kernel/sha256sums.asc') {
        return new Response(`${KERNEL_SHA}  linux-6.12.115.tar.xz\n`)
      }

      // OCI image registry (ubuntu:24.04)
      if (u.pathname === '/oci/token') {
        return json({ token: 'fake-registry-token' })
      }
      if (u.pathname === '/oci/v2/library/ubuntu/manifests/24.04') {
        const isV2 = mode === 'updates'
        const body = isV2 ? UBUNTU_INDEX_V2_BODY : UBUNTU_INDEX_V1_BODY
        const digest = isV2 ? UBUNTU_INDEX_V2_SHA : UBUNTU_INDEX_V1_SHA
        const etag = `"sha256:${digest}"`
        if (req.headers.get('if-none-match') === etag) {
          return new Response(null, { status: 304 })
        }
        const headerDigest =
          mode === 'digest-mismatch'
            ? `sha256:${'0'.repeat(64)}`
            : `sha256:${digest}`
        return new Response(body, {
          headers: {
            'content-type': 'application/vnd.oci.image.index.v1+json',
            'docker-content-digest': headerDigest,
            etag,
          },
        })
      }

      return new Response('not found', { status: 404 })
    },
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(() => {
  server.stop(true)
})

describe('version parsing and numeric comparison', () => {
  test('compares plain numeric versions numerically', () => {
    expect(compareVersions('1.4.10', '1.4.3')).toBe(1)
    expect(compareVersions('2.1.334', '2.1.310')).toBe(1)
    expect(compareVersions('6.12.112', '6.12.99')).toBe(1)
    expect(compareVersions('1.4.3', '1.4.3')).toBe(0)
    expect(compareVersions('1.4.2', '1.4.3')).toBe(-1)
  })

  test('rejects pre-releases and non-versions', () => {
    for (const bad of [
      '2.0.0-rc.1',
      '1.0rc1',
      '2.2.0-beta.1',
      'canary',
      'latest',
      'v1.4.3',
    ]) {
      expect(() => parseReleaseVersion(bad, 'semver')).toThrow(/non-release/)
      expect(() => compareVersions(bad, '2.0.0')).toThrow(/non-release/)
    }
    expect(parseReleaseVersion('1.2.3', 'semver')).toEqual([1, 2, 3])
    expect(parseReleaseVersion('2026.12', 'pep440')).toEqual([2026, 12])
    expect(() => parseReleaseVersion('1.0rc1', 'pep440')).toThrow(/non-release/)
  })

  test('rejects pre-releases and missing tagPrefix from live upstream responses', async () => {
    mode = 'prerelease-and-bad-tags'
    requests = []
    const summary = await checkUpdates({
      lane: 'hourly',
      inventory: makeInventory(baseUrl),
      fetchImpl: makeTestFetch(),
    })
    expect(summary.updates).toEqual([])
    expect(summary.errors.map((e) => e.id).sort()).toEqual([
      'bun',
      'claude',
      'codex',
      'kimi',
    ])
    expect(summary.errors.find((e) => e.id === 'bun')?.reason).toContain(
      "does not start with required prefix 'bun-v'",
    )
    expect(summary.errors.find((e) => e.id === 'claude')?.reason).toContain(
      '2.2.0-beta.1',
    )
    expect(summary.errors.find((e) => e.id === 'codex')?.reason).toContain(
      '2.0.0-rc.1',
    )
    expect(summary.errors.find((e) => e.id === 'kimi')?.reason).toContain(
      '1.0rc1',
    )
  })

  test('applyUpdates refuses pre-release versions via Zod schema', () => {
    const inv = makeInventory(baseUrl)
    expect(() =>
      applyUpdates(inv, [
        {
          id: 'claude',
          name: 'Claude Code',
          fromVersion: '2.1.310',
          toVersion: '2.2.0-beta.1',
          sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
          digestSource: 'upstream',
          digestNotes: [],
        },
      ]),
    ).toThrow(/plain release version/)
  })
})

describe('checkUpdates', () => {
  test('reports up-to-date, uses mirab.addis.gg/inside UA, sends GITHUB_TOKEN only to api.github.com, and caches 304', async () => {
    mode = 'up-to-date'
    requests = []
    const inv = makeInventory(baseUrl)

    const first = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      githubToken: 'test-gh-token',
      fetchImpl: makeTestFetch(),
    })
    expect(first.errors).toEqual([])
    expect(first.updates).toEqual([])
    expect(first.upToDate).toEqual(['bun', 'claude', 'codex', 'kimi'])
    expect(USER_AGENT).toBe('mirab-updater (+https://mirab.addis.gg/inside)')
    expect(requests.every((r) => r.userAgent === USER_AGENT)).toBe(true)

    // Claude uses stable channel, not latest.
    expect(requests.some((r) => r.path === '/claude/stable')).toBe(true)
    expect(requests.some((r) => r.path === '/claude/latest')).toBe(false)

    // Authorization sent ONLY to api.github.com.
    expect(
      isGitHubApiUrl(
        'https://api.github.com/repos/oven-sh/bun/releases/latest',
      ),
    ).toBe(true)
    expect(
      isGitHubApiUrl('https://evil.example/repos/oven-sh/bun/releases/latest'),
    ).toBe(false)
    expect(
      isGitHubApiUrl('http://api.github.com/repos/oven-sh/bun/releases/latest'),
    ).toBe(false)
    const ghReq = requests.find((r) => r.path.startsWith('/gh/'))
    expect(ghReq?.authorization).toBe('Bearer test-gh-token')
    for (const r of requests.filter((x) => !x.path.startsWith('/gh/'))) {
      expect(r.authorization).toBeNull()
    }

    // Second run uses cached ETags and gets 304.
    requests = []
    const second = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      cache: first.cache,
      fetchImpl: makeTestFetch(),
    })
    expect(second.errors).toEqual([])
    expect(second.updates).toEqual([])
    expect(requests.every((r) => r.ifNoneMatch !== null)).toBe(true)
  })

  test('does not lose updates when a downstream fetch fails (ETag not stored on failure)', async () => {
    // Run 1: /claude/stable returns 200 with ETag "claude-2.1.331", but manifest.json returns 503.
    mode = 'claude-manifest-503'
    requests = []
    const inv = makeInventory(baseUrl)
    const run1 = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(run1.errors.map((e) => e.id)).toEqual(['claude'])
    // The failed component's ETag MUST NOT be stored in cache OR pendingCache!
    const claudeUrl = `${baseUrl}/claude/stable`
    expect(run1.cache[claudeUrl]).toBeUndefined()
    expect(run1.pendingCache[claudeUrl]).toBeUndefined()

    // Also: updated components' ETags are held in pendingCache (not safe cache) until PR push succeeds!
    const bunUrl = 'https://api.github.com/repos/oven-sh/bun/releases/latest'
    expect(run1.cache[bunUrl]).toBeUndefined()
    expect(run1.pendingCache[bunUrl]?.etag).toBe('"bun-1.5.0"')

    // Run 2: Claude recovers. Passing run1.cache (NOT pendingCache, simulating failed push/run)
    // must still detect Claude 2.1.331 AND Bun 1.5.0 without getting a stale 304.
    mode = 'updates'
    requests = []
    const run2 = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      cache: run1.cache,
      fetchImpl: makeTestFetch(),
    })
    expect(run2.errors).toEqual([])
    expect(run2.updates.map((u) => u.id)).toEqual([
      'bun',
      'claude',
      'codex',
      'kimi',
    ])
    expect(run2.updates.find((u) => u.id === 'claude')?.toVersion).toBe(
      '2.1.331',
    )
  })

  test('daily lane checks EVERY component (hourly ones included) and tracks pinned ubuntu OCI digest without no-op PRs', async () => {
    // First: when everything matches pinned digests, daily proposes 0 updates (no daily no-op PR).
    mode = 'up-to-date'
    requests = []
    const inv = makeInventory(baseUrl)
    const noop = await checkUpdates({
      lane: 'daily',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(noop.errors).toEqual([])
    expect(noop.updates).toEqual([])
    // Daily checked BOTH daily and hourly components!
    expect(noop.checked).toEqual([
      'ubuntu',
      'linux',
      'bun',
      'node',
      'claude',
      'codex',
      'kimi',
    ])
    expect(noop.skippedLocal).toEqual(['mirab-guest-agent'])

    // Second: when OCI digest and versions change, daily proposes all of them.
    mode = 'updates'
    requests = []
    const updated = await checkUpdates({
      lane: 'daily',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(updated.errors).toEqual([])
    expect(updated.updates.map((u) => u.id)).toEqual([
      'ubuntu',
      'linux',
      'bun',
      'node',
      'claude',
      'codex',
      'kimi',
    ])
    const ubuntuUpd = updated.updates.find((u) => u.id === 'ubuntu')!
    expect(ubuntuUpd.toVersion).toBe('24.04')
    expect(ubuntuUpd.sha256).toEqual({
      index: UBUNTU_INDEX_V2_SHA,
      x64: UBUNTU_X64_V2,
      arm64: UBUNTU_ARM64_V2,
    })

    const applied = applyUpdates(inv, updated.updates)
    expect(
      applied.components.find((c) => c.id === 'ubuntu')?.sha256?.index,
    ).toBe(UBUNTU_INDEX_V2_SHA)
    expect(
      applied.components.find((c) => c.id === 'bun')?.sha256?.['darwin-arm64'],
    ).toBe(BUN_DARM64_SHA)
    expect(applied.components.find((c) => c.id === 'node')?.version).toBe(
      '24.22.0',
    )
    expect(applied.components.find((c) => c.id === 'linux')?.version).toBe(
      '6.12.115',
    )
  })

  test('fails closed when configured checksumAsset is missing (no silent fallback)', async () => {
    mode = 'missing-checksum-asset'
    const inv = makeInventory(baseUrl, { bunChecksumAsset: 'SHASUMS256.txt' })
    const summary = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(summary.updates.map((u) => u.id)).not.toContain('bun')
    const bunErr = summary.errors.find((e) => e.id === 'bun')
    expect(bunErr?.kind).toBe('upstream-error')
    expect(bunErr?.reason).toContain(
      'missing required checksum asset SHASUMS256.txt',
    )
  })

  test('downloads and hashes locally only when no checksumAsset is configured and upstream publishes no digest', async () => {
    mode = 'no-digest-fallback'
    const inv = makeInventory(baseUrl, { bunChecksumAsset: null })
    const summary = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(summary.errors).toEqual([])
    const bun = summary.updates.find((u) => u.id === 'bun')!
    expect(bun.digestSource).toBe('downloaded')
    expect(bun.sha256?.x64).toBe(BUN_X64_SHA)
    const body = formatPrBody('hourly', summary.updates, summary.errors)
    expect(body).toContain('downloaded & hashed locally')
    expect(body).toContain('Locally hashed digests')
  })

  test('records timeout errors, keeps checking other sources, and includes errors in step summary', async () => {
    mode = 'timeout-claude'
    const summary = await checkUpdates({
      lane: 'hourly',
      inventory: makeInventory(baseUrl),
      fetchImpl: makeTestFetch(),
      timeoutMs: 80,
    })
    expect(summary.errors.map((e) => e.id)).toEqual(['claude'])
    expect(summary.errors[0]?.reason).toContain('timed out')
    // Other sources were still checked and resolved.
    expect(summary.updates.map((u) => u.id)).toEqual(['bun', 'codex', 'kimi'])
    const md = formatStepSummary(summary)
    expect(md).toContain('### Errors')
    expect(md).toContain('claude')
    expect(md).toContain('timed out')
  })

  test('rejects digest mismatches across GitHub, npm, and OCI image', async () => {
    mode = 'digest-mismatch'
    const summary = await checkUpdates({
      lane: 'daily',
      inventory: makeInventory(baseUrl),
      fetchImpl: makeTestFetch(),
    })
    expect(summary.errors.map((e) => e.id).sort()).toEqual([
      'bun',
      'codex',
      'ubuntu',
    ])
    expect(summary.errors.every((e) => e.kind === 'digest-mismatch')).toBe(true)
  })
})

describe('PR lane matching, CHANGELOG updates, and syncUpdatePr', () => {
  test('findLanePr ignores fork PRs and matches only in-repo lane branches', () => {
    const prs = [
      {
        number: 10,
        title: 'Guest: update bun',
        headRefName: 'mirab-updater/guest-hourly-fork',
        isCrossRepository: true,
        body: 'spoofed',
      },
      {
        number: 11,
        title: 'Guest: update node',
        headRefName: 'mirab-updater/guest-daily-20261202-090000',
        isCrossRepository: false,
        body: 'daily',
      },
      {
        number: 12,
        title: 'Guest: update bun',
        headRefName: 'mirab-updater/guest-hourly-20261202-100000',
        isCrossRepository: false,
        body: 'hourly',
      },
    ]
    expect(findLanePr(prs, 'hourly')?.number).toBe(12)
    expect(findLanePr(prs, 'daily')?.number).toBe(11)
    expect(formatPrTitle(['bun', 'claude'])).toBe('Guest: update bun, claude')
  })

  test('updateChangelog adds an entry under the current version that passes scripts/changelog.ts', () => {
    const before = [
      '# Changelog',
      '',
      '## 0.2.3',
      '',
      '### Added',
      '',
      '- Something already here.',
      '',
      '## 0.2.2',
      '',
      '### Added',
      '',
      '- Older.',
      '',
    ].join('\n')
    const after = updateChangelog(before, '0.2.3', [
      {
        id: 'bun',
        name: 'Bun',
        fromVersion: '1.4.3',
        toVersion: '1.5.0',
      },
    ])
    expect(after).toContain('### Changed')
    expect(after).toContain('Guest image (`guest-agent/components.json`)')
    expect(after).toContain('Bun (`1.4.3` -> `1.5.0`)')
    expect(
      changelogProblem({
        changed: ['guest-agent/components.json', 'CHANGELOG.md'],
        version: '0.2.3',
        before,
        after,
      }),
    ).toBeUndefined()
  })

  test('mergePrBody appends new updates without overwriting earlier warnings', () => {
    const first = formatPrBody(
      'hourly',
      [
        {
          id: 'bun',
          name: 'Bun',
          fromVersion: '1.4.3',
          toVersion: '1.5.0',
          digestSource: 'downloaded',
          digestNotes: ['x64: downloaded bun-linux-x64.zip and hashed locally'],
        },
      ],
      [],
    )
    const second = formatPrBody(
      'hourly',
      [
        {
          id: 'claude',
          name: 'Claude Code',
          fromVersion: '2.1.310',
          toVersion: '2.1.331',
          digestSource: 'upstream',
          digestNotes: [],
        },
      ],
      [],
    )
    const combined = mergePrBody(first, second)
    expect(combined).toContain(
      'downloaded bun-linux-x64.zip and hashed locally',
    )
    expect(combined).toContain('Claude Code')
    expect(combined).toContain('---')
  })

  test('syncUpdatePr creates a PR, ignores fork PRs, writes CHANGELOG.md, and appends to body on second run', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'sync-pr-'))
    const origPath = process.env.PATH ?? ''
    try {
      const originBare = join(dir, 'origin.git')
      const work = join(dir, 'work')
      const binDir = join(dir, 'bin')
      const ghStateFile = join(dir, 'gh-state.json')
      const ghLogFile = join(dir, 'gh-calls.log')
      mkdirSync(binDir, { recursive: true })

      const git = (args: string[], cwd: string) => {
        const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
        if (r.status !== 0) {
          throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
        }
        return r.stdout.trim()
      }

      git(['init', '--bare', '-b', 'main', originBare], dir)
      git(['clone', originBare, work], dir)
      git(['config', 'user.name', 'github-actions[bot]'], work)
      git(
        [
          'config',
          'user.email',
          '41898282+github-actions[bot]@users.noreply.github.com',
        ],
        work,
      )

      mkdirSync(join(work, 'guest-agent'), { recursive: true })
      const baseInv = makeInventory(baseUrl)
      writeFileSync(
        join(work, 'guest-agent/components.json'),
        JSON.stringify(baseInv, null, 2) + '\n',
      )
      writeFileSync(
        join(work, 'package.json'),
        JSON.stringify({ name: 'mirab', version: '0.2.3' }, null, 2) + '\n',
      )
      writeFileSync(
        join(work, 'CHANGELOG.md'),
        '# Changelog\n\n## 0.2.3\n\n### Added\n\n- Initial.\n',
      )
      git(['add', '.'], work)
      git(['commit', '-m', 'initial'], work)
      git(['push', '-u', 'origin', 'main'], work)

      // Seed fake gh with a fork PR that has a matching hourly branch prefix (must be ignored!).
      writeFileSync(
        ghStateFile,
        JSON.stringify(
          [
            {
              number: 99,
              title: 'Spoofed fork PR',
              headRefName: 'mirab-updater/guest-hourly-fork',
              isCrossRepository: true,
              body: 'from fork',
            },
          ],
          null,
          2,
        ),
      )

      const fakeGh = join(binDir, 'gh')
      writeFileSync(
        fakeGh,
        `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(ghLogFile)}, JSON.stringify(args) + '\\n')
const statePath = ${JSON.stringify(ghStateFile)}
const prs = JSON.parse(readFileSync(statePath, 'utf8'))
if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify(prs))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1]
  const title = args[args.indexOf('--title') + 1]
  const body = args[args.indexOf('--body') + 1]
  const num = prs.length + 100
  prs.push({ number: num, title, headRefName: head, isCrossRepository: false, body })
  writeFileSync(statePath, JSON.stringify(prs, null, 2))
  console.log('https://github.com/addiscorp/mirab/pull/' + num)
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'edit') {
  const num = Number(args[2])
  const pr = prs.find((p) => p.number === num)
  if (!pr) process.exit(1)
  pr.title = args[args.indexOf('--title') + 1]
  pr.body = args[args.indexOf('--body') + 1]
  writeFileSync(statePath, JSON.stringify(prs, null, 2))
  process.exit(0)
}
process.exit(1)
`,
      )
      chmodSync(fakeGh, 0o755)
      process.env.PATH = `${binDir}:${origPath}`

      // Run 1: proposes Bun with a locally-hashed warning -> opens a new PR (ignoring fork PR #99).
      const run1Summary: CheckSummary = {
        lane: 'hourly',
        checked: ['bun'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'bun',
            name: 'Bun',
            fromVersion: '1.4.3',
            toVersion: '1.5.0',
            sha256: {
              x64: BUN_X64_SHA,
              arm64: BUN_ARM64_SHA,
              'darwin-x64': BUN_DX64_SHA,
              'darwin-arm64': BUN_DARM64_SHA,
            },
            digestSource: 'downloaded',
            digestNotes: [
              'x64: downloaded bun-linux-x64.zip and hashed locally (upstream published no digest)',
            ],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      }
      const res1 = syncUpdatePr(
        work,
        join(work, 'guest-agent/components.json'),
        run1Summary,
      )
      expect(res1.action).toBe('created')
      expect(res1.pr).toContain('/pull/101')

      const calls1 = readFileSync(ghLogFile, 'utf8')
      expect(calls1).toContain('"--limit","200"')
      expect(calls1).toContain('isCrossRepository')

      const changelogAfter1 = readFileSync(join(work, 'CHANGELOG.md'), 'utf8')
      expect(changelogAfter1).toContain('Bun (`1.4.3` -> `1.5.0`)')

      // Run 2: adds Claude to the SAME open PR -> updates title, updates CHANGELOG, APPENDS body preserving Bun warning!
      const run2Summary: CheckSummary = {
        lane: 'hourly',
        checked: ['claude'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'claude',
            name: 'Claude Code',
            fromVersion: '2.1.310',
            toVersion: '2.1.331',
            sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
            digestSource: 'upstream',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      }
      const res2 = syncUpdatePr(
        work,
        join(work, 'guest-agent/components.json'),
        run2Summary,
      )
      expect(res2.action).toBe('updated')
      expect(res2.pr).toBe('#101')

      const finalPrs = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        title: string
        body: string
      }[]
      const pr101 = finalPrs.find((p) => p.number === 101)!
      expect(pr101.title).toBe('Guest: update bun, claude')
      expect(pr101.body).toContain(
        'downloaded bun-linux-x64.zip and hashed locally',
      )
      expect(pr101.body).toContain('Claude Code')

      const changelogAfter2 = readFileSync(join(work, 'CHANGELOG.md'), 'utf8')
      expect(changelogAfter2).toContain('Bun (`1.4.3` -> `1.5.0`)')
      expect(changelogAfter2).toContain('Claude Code (`2.1.310` -> `2.1.331`)')

      // Run 3: same Claude update again -> noop (no empty commit).
      const res3 = syncUpdatePr(
        work,
        join(work, 'guest-agent/components.json'),
        run2Summary,
      )
      expect(res3.action).toBe('noop')
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function setupBareRepoWithFakeGh(
    prefix: string,
    initialPrs: {
      number: number
      title: string
      headRefName: string
      isCrossRepository: boolean
      body?: string
    }[] = [],
  ) {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, prefix))
    const originBare = join(dir, 'origin.git')
    const work = join(dir, 'work')
    const binDir = join(dir, 'bin')
    const ghStateFile = join(dir, 'gh-state.json')
    const ghLogFile = join(dir, 'gh-calls.log')
    mkdirSync(binDir, { recursive: true })

    const git = (args: string[], cwd: string) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
      }
      return r.stdout.trim()
    }

    git(['init', '--bare', '-b', 'main', originBare], dir)
    git(['clone', originBare, work], dir)
    git(['config', 'user.name', 'github-actions[bot]'], work)
    git(
      [
        'config',
        'user.email',
        '41898282+github-actions[bot]@users.noreply.github.com',
      ],
      work,
    )

    mkdirSync(join(work, 'guest-agent'), { recursive: true })
    const baseInv = makeInventory(baseUrl)
    writeFileSync(
      join(work, 'guest-agent/components.json'),
      JSON.stringify(baseInv, null, 2) + '\n',
    )
    writeFileSync(
      join(work, 'package.json'),
      JSON.stringify({ name: 'mirab', version: '0.2.3' }, null, 2) + '\n',
    )
    writeFileSync(
      join(work, 'CHANGELOG.md'),
      '# Changelog\n\n## 0.2.3\n\n### Added\n\n- Initial.\n',
    )
    git(['add', '.'], work)
    git(['commit', '-m', 'initial'], work)
    git(['push', '-u', 'origin', 'main'], work)

    writeFileSync(ghStateFile, JSON.stringify(initialPrs, null, 2))
    const fakeGh = join(binDir, 'gh')
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(ghLogFile)}, JSON.stringify(args) + '\\n')
const statePath = ${JSON.stringify(ghStateFile)}
const prs = JSON.parse(readFileSync(statePath, 'utf8'))
if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify(prs))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1]
  const title = args[args.indexOf('--title') + 1]
  const body = args[args.indexOf('--body') + 1]
  const num = prs.length + 100
  prs.push({ number: num, title, headRefName: head, isCrossRepository: false, body })
  writeFileSync(statePath, JSON.stringify(prs, null, 2))
  console.log('https://github.com/addiscorp/mirab/pull/' + num)
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'edit') {
  const num = Number(args[2])
  const pr = prs.find((p) => p.number === num)
  if (!pr) process.exit(1)
  pr.title = args[args.indexOf('--title') + 1]
  pr.body = args[args.indexOf('--body') + 1]
  writeFileSync(statePath, JSON.stringify(prs, null, 2))
  process.exit(0)
}
process.exit(1)
`,
    )
    chmodSync(fakeGh, 0o755)
    return { dir, originBare, work, binDir, ghStateFile, ghLogFile, git }
  }

  test('prevents duplicate PRs across hourly and daily lanes (and vice versa) without poisoning cache', () => {
    const { dir, work, binDir, ghStateFile } =
      setupBareRepoWithFakeGh('cross-lane-dedup-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')
      const claudeUrl = `${baseUrl}/claude/stable`
      const nodeUrl = `${baseUrl}/node/index.json`

      const claudeUpdate = {
        id: 'claude',
        name: 'Claude Code',
        fromVersion: '2.1.310',
        toVersion: '2.1.331',
        sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
        digestSource: 'upstream' as const,
        digestNotes: [],
        cacheUrl: claudeUrl,
      }
      const nodeUpdate = {
        id: 'node',
        name: 'Node.js',
        fromVersion: '24.21.0',
        toVersion: '24.22.0',
        sha256: { x64: NODE_X64_SHA, arm64: NODE_ARM64_SHA },
        digestSource: 'upstream' as const,
        digestNotes: [],
        cacheUrl: nodeUrl,
      }

      // 1. Hourly lane opens PR #100 for Claude 2.1.331.
      const hourlyRes = syncUpdatePr(work, invPath, {
        lane: 'hourly',
        checked: ['claude'],
        upToDate: [],
        skippedLocal: [],
        updates: [claudeUpdate],
        errors: [],
        cache: {},
        pendingCache: { [claudeUrl]: { etag: '"claude-2.1.331"' } },
      })
      expect(hourlyRes.action).toBe('created')
      expect(hourlyRes.pr).toContain('/pull/100')

      // 2. Daily runs at 09:00 UTC before PR #100 is merged and finds the same Claude update.
      //    Must skip Claude and NOT open a second PR.
      const dailyDupSummary: CheckSummary = {
        lane: 'daily',
        checked: ['claude'],
        upToDate: [],
        skippedLocal: [],
        updates: [claudeUpdate],
        errors: [],
        cache: { 'https://example.test/ok': { etag: '"ok"' } },
        pendingCache: { [claudeUrl]: { etag: '"claude-2.1.331"' } },
      }
      const dailyDupRes = syncUpdatePr(work, invPath, dailyDupSummary)
      expect(dailyDupRes.action).toBe('noop')
      expect(dailyDupRes.skippedDuplicates).toEqual(['claude'])
      const prsAfterDup = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        title: string
      }[]
      expect(prsAfterDup.length).toBe(1)

      // Cache saved for daily must NOT include the skipped Claude ETag.
      const savedAfterDup = buildSafeSavedCache(dailyDupSummary, dailyDupRes)
      expect(savedAfterDup[claudeUrl]).toBeUndefined()
      expect(savedAfterDup['https://example.test/ok']?.etag).toBe('"ok"')

      // 3. Daily runs with Claude (already in hourly PR #100) AND Node (not in hourly PR).
      //    Must open daily PR #101 carrying ONLY Node, skipping Claude.
      const dailyMixedSummary: CheckSummary = {
        lane: 'daily',
        checked: ['claude', 'node'],
        upToDate: [],
        skippedLocal: [],
        updates: [claudeUpdate, nodeUpdate],
        errors: [],
        cache: {},
        pendingCache: {
          [claudeUrl]: { etag: '"claude-2.1.331"' },
          [nodeUrl]: { etag: '"node-22"' },
        },
      }
      const dailyMixedRes = syncUpdatePr(work, invPath, dailyMixedSummary)
      expect(dailyMixedRes.action).toBe('created')
      expect(dailyMixedRes.skippedDuplicates).toEqual(['claude'])
      const prsAfterMixed = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        title: string
        body: string
      }[]
      expect(prsAfterMixed.length).toBe(2)
      const pr101 = prsAfterMixed.find((p) => p.number === 101)!
      expect(pr101.title).toBe('Guest: update node')
      expect(pr101.body).not.toContain('Claude Code')
      const dailyBranchInv = JSON.parse(
        readFileSync(invPath, 'utf8'),
      ) as GuestComponents
      expect(
        dailyBranchInv.components.find((c) => c.id === 'node')?.version,
      ).toBe('24.22.0')
      expect(
        dailyBranchInv.components.find((c) => c.id === 'claude')?.version,
      ).toBe('2.1.310')

      // Cache saved for daily keeps Node's ETag but still omits skipped Claude's ETag.
      const savedAfterMixed = buildSafeSavedCache(
        dailyMixedSummary,
        dailyMixedRes,
      )
      expect(savedAfterMixed[nodeUrl]?.etag).toBe('"node-22"')
      expect(savedAfterMixed[claudeUrl]).toBeUndefined()

      // 4. Vice versa: if daily PR already carries bun 1.5.1, hourly skips bun 1.5.0 (older) and 1.5.1 (same).
      const bunInDaily = {
        id: 'bun',
        name: 'Bun',
        fromVersion: '1.4.3',
        toVersion: '1.5.1',
        sha256: {
          x64: BUN_X64_SHA,
          arm64: BUN_ARM64_SHA,
          'darwin-x64': BUN_DX64_SHA,
          'darwin-arm64': BUN_DARM64_SHA,
        },
        digestSource: 'upstream' as const,
        digestNotes: [],
      }
      const dailyBunRes = syncUpdatePr(work, invPath, {
        lane: 'daily',
        checked: ['bun'],
        upToDate: [],
        skippedLocal: [],
        updates: [bunInDaily],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(dailyBunRes.action).toBe('updated')
      expect(dailyBunRes.pr).toBe('#101')

      // Hourly tries to propose bun 1.5.0 (older than daily's 1.5.1) -> skipped!
      const hourlyOldBunRes = syncUpdatePr(work, invPath, {
        lane: 'hourly',
        checked: ['bun'],
        upToDate: [],
        skippedLocal: [],
        updates: [{ ...bunInDaily, toVersion: '1.5.0' }],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(hourlyOldBunRes.action).toBe('noop')
      expect(hourlyOldBunRes.skippedDuplicates).toEqual(['bun'])

      // Digest-only dedup helper (ubuntu OCI digest).
      const ubuntuUpd = {
        id: 'ubuntu',
        name: 'Ubuntu',
        fromVersion: '24.04',
        toVersion: '24.04',
        sha256: {
          index: UBUNTU_INDEX_V2_SHA,
          x64: UBUNTU_X64_V2,
          arm64: UBUNTU_ARM64_V2,
        },
        digestSource: 'upstream' as const,
        digestNotes: [],
      }
      const digestFiltered = filterUpdatesCoveredByOtherLane(
        [ubuntuUpd],
        [ubuntuUpd],
      )
      expect(digestFiltered.kept).toEqual([])
      expect(digestFiltered.skipped.map((u) => u.id)).toEqual(['ubuntu'])
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('recovers from CHANGELOG.md conflict by regenerating from main, preserves main updates, and refuses to force-push over non-bot commits', () => {
    const { dir, originBare, work, binDir, ghStateFile, git } =
      setupBareRepoWithFakeGh('changelog-conflict-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      // 1. Hourly opens PR #100 updating Bun (adds `### Changed` to CHANGELOG.md).
      const run1 = syncUpdatePr(work, invPath, {
        lane: 'hourly',
        checked: ['bun'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'bun',
            name: 'Bun',
            fromVersion: '1.4.3',
            toVersion: '1.5.0',
            sha256: {
              x64: BUN_X64_SHA,
              arm64: BUN_ARM64_SHA,
              'darwin-x64': BUN_DX64_SHA,
              'darwin-arm64': BUN_DARM64_SHA,
            },
            digestSource: 'downloaded',
            digestNotes: [
              'x64: downloaded bun-linux-x64.zip and hashed locally',
            ],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(run1.action).toBe('created')
      const laneBranch = run1.branch!

      // 2. A human merges a PR onto main that ALSO adds `### Changed` under `## 0.2.3`
      //    in CHANGELOG.md (the exact conflict that broke `git merge origin/main`),
      //    AND bumps Node on main to 24.22.0.
      const humanClone = join(dir, 'human')
      git(['clone', originBare, humanClone], dir)
      git(['config', 'user.name', 'Sami Fouad'], humanClone)
      git(['config', 'user.email', 'sami@addis.gg'], humanClone)
      const humanChangelog = [
        '# Changelog',
        '',
        '## 0.2.3',
        '',
        '### Added',
        '',
        '- Initial.',
        '',
        '### Changed',
        '',
        '- **CLI**: human edit on main.',
        '',
      ].join('\n')
      writeFileSync(join(humanClone, 'CHANGELOG.md'), humanChangelog)
      const mainInv = JSON.parse(
        readFileSync(join(humanClone, 'guest-agent/components.json'), 'utf8'),
      ) as GuestComponents
      const nodeComp = mainInv.components.find((c) => c.id === 'node')!
      nodeComp.version = '24.22.0'
      nodeComp.sha256 = { x64: NODE_X64_SHA, arm64: NODE_ARM64_SHA }
      writeFileSync(
        join(humanClone, 'guest-agent/components.json'),
        JSON.stringify(mainInv, null, 2) + '\n',
      )
      git(['add', 'CHANGELOG.md', 'guest-agent/components.json'], humanClone)
      git(['commit', '-m', 'human changelog + node update on main'], humanClone)
      git(['push', 'origin', 'main'], humanClone)
      const newMainSha = git(['rev-parse', 'HEAD'], humanClone)

      // 3. Hourly Run 2 proposes Claude 2.1.331 while PR #100 is open and conflicted with main.
      //    Must recover by regenerating from current main, re-applying Bun + Claude,
      //    preserving main's human CHANGELOG entry AND Node 24.22.0.
      const run2 = syncUpdatePr(work, invPath, {
        lane: 'hourly',
        checked: ['claude'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'claude',
            name: 'Claude Code',
            fromVersion: '2.1.310',
            toVersion: '2.1.331',
            sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
            digestSource: 'upstream',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(run2.action).toBe('updated')
      expect(run2.pr).toBe('#100')

      // Regenerated branch is based directly on newMainSha (clean single commit, no conflict).
      git(['fetch', 'origin', laneBranch], work)
      const parentSha = git(['rev-parse', `origin/${laneBranch}^`], work)
      expect(parentSha).toBe(newMainSha)

      const regeneratedInv = JSON.parse(
        git(['show', `origin/${laneBranch}:guest-agent/components.json`], work),
      ) as GuestComponents
      expect(
        regeneratedInv.components.find((c) => c.id === 'bun')?.version,
      ).toBe('1.5.0')
      expect(
        regeneratedInv.components.find((c) => c.id === 'claude')?.version,
      ).toBe('2.1.331')
      // Main's concurrent Node update was NOT reverted!
      expect(
        regeneratedInv.components.find((c) => c.id === 'node')?.version,
      ).toBe('24.22.0')

      const regeneratedChangelog = git(
        ['show', `origin/${laneBranch}:CHANGELOG.md`],
        work,
      )
      expect(regeneratedChangelog).toContain('- **CLI**: human edit on main.')
      expect(regeneratedChangelog).toContain('Bun (`1.4.3` -> `1.5.0`)')
      expect(regeneratedChangelog).toContain(
        'Claude Code (`2.1.310` -> `2.1.331`)',
      )
      expect(
        changelogProblem({
          changed: ['guest-agent/components.json', 'CHANGELOG.md'],
          version: '0.2.3',
          before: humanChangelog,
          after: regeneratedChangelog,
        }),
      ).toBeUndefined()

      const prsAfterRun2 = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        title: string
        body: string
      }[]
      expect(prsAfterRun2[0]?.title).toBe('Guest: update bun, claude')
      expect(prsAfterRun2[0]?.body).toContain(
        'downloaded bun-linux-x64.zip and hashed locally',
      )
      expect(prsAfterRun2[0]?.body).toContain('Claude Code')

      // 4. Now a human pushes a commit onto the open lane branch.
      git(['fetch', 'origin', laneBranch], humanClone)
      git(['checkout', '-B', laneBranch, `origin/${laneBranch}`], humanClone)
      writeFileSync(join(humanClone, 'HUMAN_NOTE.txt'), 'do not overwrite\n')
      git(['add', 'HUMAN_NOTE.txt'], humanClone)
      git(['commit', '-m', 'human tweak on lane branch'], humanClone)
      git(['push', 'origin', laneBranch], humanClone)
      const humanTipSha = git(['rev-parse', 'HEAD'], humanClone)

      // 5. Hourly Run 3 tries to add Codex -> MUST stop and report, NEVER force-push!
      const run3Summary: CheckSummary = {
        lane: 'hourly',
        checked: ['codex'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'codex',
            name: 'Codex CLI',
            fromVersion: '0.41.0',
            toVersion: '0.42.0',
            sha256: { tarball: NPM_SHA256 },
            digestSource: 'downloaded',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      }
      const run3 = syncUpdatePr(work, invPath, run3Summary)
      expect(run3.action).toBe('blocked')
      expect(run3.branch).toBe(laneBranch)
      expect(run3.pr).toBe('#100')
      expect(run3.reason).toContain('non-bot commit')
      expect(run3.nonBotCommits?.length).toBe(1)
      expect(run3.nonBotCommits?.[0]?.sha).toBe(humanTipSha)
      expect(run3.nonBotCommits?.[0]?.authorName).toBe('Sami Fouad')

      // Origin branch was NOT force-pushed or modified at all.
      git(['fetch', 'origin', laneBranch], work)
      expect(git(['rev-parse', `origin/${laneBranch}`], work)).toBe(humanTipSha)
      expect(git(['show', `origin/${laneBranch}:HUMAN_NOTE.txt`], work)).toBe(
        'do not overwrite',
      )
      const prsAfterRun3 = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        title: string
      }[]
      expect(prsAfterRun3[0]?.title).toBe('Guest: update bun, claude')

      // Step summary reports the blocked non-bot commit clearly.
      const md = formatStepSummary(run3Summary, run3)
      expect(md).toContain('**blocked**')
      expect(md).toContain('Non-bot commits blocking branch regeneration')
      expect(md).toContain('Sami Fouad')
      expect(md).toContain(humanTipSha.slice(0, 12))
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('bot identity check accepts GitHub bot identities and rejects humans', () => {
    expect(
      isBotIdentity(
        'github-actions[bot]',
        '41898282+github-actions[bot]@users.noreply.github.com',
      ),
    ).toBe(true)
    expect(
      isBotIdentity(
        'mirab-updater[bot]',
        '999999+mirab-updater[bot]@users.noreply.github.com',
      ),
    ).toBe(true)
    expect(isBotIdentity('Sami Fouad', 'sami@addis.gg')).toBe(false)
    expect(isBotIdentity('github-actions[bot]', 'spoofed@example.com')).toBe(
      false,
    )
    expect(
      isBotIdentity(
        'Sami Fouad',
        '41898282+github-actions[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
  })

  test('combinePendingAndNewUpdates drops pending updates already superseded by main', () => {
    const mainInv = makeInventory(baseUrl)
    mainInv.components.find((c) => c.id === 'bun')!.version = '1.5.0'
    const combined = combinePendingAndNewUpdates(
      mainInv,
      [
        {
          id: 'bun',
          name: 'Bun',
          fromVersion: '1.4.3',
          toVersion: '1.5.0',
          digestSource: 'upstream',
          digestNotes: [],
        },
      ],
      [
        {
          id: 'claude',
          name: 'Claude Code',
          fromVersion: '2.1.310',
          toVersion: '2.1.331',
          digestSource: 'upstream',
          digestNotes: [],
        },
      ],
    )
    expect(combined.map((u) => u.id)).toEqual(['claude'])
  })
})

describe('workflow propose job condition and proposal schema validation', () => {
  /**
   * Evaluate a GitHub Actions job `if:` expression with GitHub's exact rule:
   * when no status check function (`always()`, `cancelled()`, `success()`,
   * `failure()`) appears in the expression, GitHub implicitly wraps it in
   * `success() && (...)`, which evaluates to `false` whenever any `needs` job
   * failed.
   */
  function evaluateProposeIf(
    rawIf: string,
    ctx: {
      checkResult: 'success' | 'failure' | 'cancelled'
      cancelled: boolean
      hasUpdates: boolean
    },
  ): boolean {
    const expr = rawIf
      .trim()
      .replace(/^\$\{\{\s*/, '')
      .replace(/\s*\}\}$/, '')
    const hasStatusFn = /\b(?:always|cancelled|success|failure)\(\)/.test(expr)
    const implicitSuccess = ctx.checkResult === 'success' && !ctx.cancelled
    if (!hasStatusFn && !implicitSuccess) return false

    const js = expr
      .replaceAll('!cancelled()', String(!ctx.cancelled))
      .replaceAll('cancelled()', String(ctx.cancelled))
      .replaceAll('always()', 'true')
      .replaceAll('success()', String(implicitSuccess))
      .replaceAll('failure()', String(ctx.checkResult === 'failure'))
      .replaceAll('needs.check.result', JSON.stringify(ctx.checkResult))
      .replaceAll(
        'needs.check.outputs.has_updates',
        JSON.stringify(ctx.hasUpdates ? 'true' : 'false'),
      )
    return Boolean(new Function(`return (${js})`)())
  }

  for (const file of [
    '.github/workflows/check-updates-hourly.yml',
    '.github/workflows/check-updates-daily.yml',
  ]) {
    test(`${file}: propose runs when check fails with healthy updates, skips when cancelled or no updates, and keeps schedule commented out`, () => {
      const text = readFileSync(join(ROOT, file), 'utf8')
      // Schedule stays commented out until Sami's GitHub App is configured.
      expect(text).not.toMatch(/^\s+schedule:/m)

      const proposeSection = text.slice(text.indexOf('\n  propose:'))
      // Hourly and daily propose jobs share a non-cancelling concurrency group
      // so the 09:00 UTC overlap cannot race gh pr list / gh pr create.
      expect(proposeSection).toContain('group: check-updates-propose')
      expect(proposeSection).toContain('cancel-in-progress: false')
      const m = /^\s+if:\s*(.+)$/m.exec(proposeSection)
      expect(m).not.toBeNull()
      const rawIf = m![1]!

      // Must explicitly use !cancelled() (a status check function) so GitHub
      // does not prepend implicit success() and skip propose when one source fails.
      expect(rawIf).toContain('!cancelled()')
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: false,
          hasUpdates: true,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'success',
          cancelled: false,
          hasUpdates: true,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: true,
          hasUpdates: true,
        }),
      ).toBe(false)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: false,
          hasUpdates: false,
        }),
      ).toBe(false)
    })
  }

  test('parseCheckSummary validates proposal-*.json strictly in the write job', () => {
    const valid: CheckSummary = {
      lane: 'hourly',
      checked: ['claude'],
      upToDate: [],
      skippedLocal: [],
      updates: [
        {
          id: 'claude',
          name: 'Claude Code',
          fromVersion: '2.1.310',
          toVersion: '2.1.331',
          sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
          digestSource: 'upstream',
          digestNotes: [],
        },
      ],
      errors: [],
      cache: {},
      pendingCache: {},
    }
    expect(parseCheckSummary(valid).lane).toBe('hourly')
    // Rejects invalid lane, pre-release version, bad sha256, missing fields.
    expect(() => parseCheckSummary({ ...valid, lane: 'weekly' })).toThrow()
    expect(() =>
      parseCheckSummary({
        ...valid,
        updates: [{ ...valid.updates[0]!, toVersion: '2.2.0-beta.1' }],
      }),
    ).toThrow(/plain release version/)
    expect(() =>
      parseCheckSummary({
        ...valid,
        updates: [{ ...valid.updates[0]!, sha256: { x64: 'not-a-sha' } }],
      }),
    ).toThrow(/sha256/)
    expect(() => parseCheckSummary({ lane: 'hourly' })).toThrow()
  })
})

describe('check-updates CLI error exit, step summary, and cache safety', () => {
  async function runCli(
    args: string[],
    env: Record<string, string | undefined> = {},
  ) {
    const proc = Bun.spawn(
      ['bun', join(ROOT, 'scripts/check-updates.ts'), ...args],
      {
        cwd: ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, ...env },
      },
    )
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { status, stdout, stderr }
  }

  test('exits non-zero on upstream error, writes GITHUB_STEP_SUMMARY, and never saves cache', async () => {
    mode = 'upstream-error'
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'cli-err-'))
    try {
      const invPath = join(dir, 'components.json')
      const cachePath = join(dir, 'cache.json')
      const summaryPath = join(dir, 'step-summary.md')
      const proposalPath = join(dir, 'proposal.json')
      const inv = makeInventory(baseUrl)
      inv.components = inv.components.filter((c) => c.id === 'claude')
      inv.components[0]!.upstream = {
        type: 'claude-manifest',
        baseUrl: `${baseUrl}/does-not-exist`,
        channel: 'stable',
        platforms: { x64: 'linux-x64', arm64: 'linux-arm64' },
      }
      writeFileSync(invPath, JSON.stringify(inv, null, 2))

      const res = await runCli(
        [
          '--lane',
          'hourly',
          '--inventory',
          invPath,
          '--cache',
          cachePath,
          '--write-proposal',
          proposalPath,
          '--save-cache-if-noop',
          '--json',
        ],
        { GITHUB_STEP_SUMMARY: summaryPath },
      )
      expect(res.status).toBe(1)
      expect(existsSync(cachePath)).toBe(false)
      expect(readFileSync(summaryPath, 'utf8')).toContain('### Errors')
      const parsed = JSON.parse(res.stdout) as CheckSummary
      expect(parsed.errors.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('saves cache on successful no-op run with --save-cache-if-noop', async () => {
    mode = 'up-to-date'
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'cli-ok-'))
    try {
      const invPath = join(dir, 'components.json')
      const cachePath = join(dir, 'cache.json')
      const inv = makeInventory(baseUrl)
      inv.components = inv.components.filter((c) => c.id === 'claude')
      writeFileSync(invPath, JSON.stringify(inv, null, 2))

      const res = await runCli([
        '--lane',
        'hourly',
        '--inventory',
        invPath,
        '--cache',
        cachePath,
        '--save-cache-if-noop',
        '--json',
      ])
      expect(res.status).toBe(0)
      expect(existsSync(cachePath)).toBe(true)
      const saved = JSON.parse(readFileSync(cachePath, 'utf8')) as HttpCache
      expect(saved[`${baseUrl}/claude/stable`]?.etag).toBe('"claude-2.1.310"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('CLI --apply-proposal rejects malformed proposal JSON before touching git or gh', async () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'cli-bad-proposal-'))
    try {
      const proposalPath = join(dir, 'proposal.json')
      writeFileSync(
        proposalPath,
        JSON.stringify({
          lane: 'invalid-lane',
          checked: [],
          upToDate: [],
          skippedLocal: [],
          updates: [],
          errors: [],
          cache: {},
          pendingCache: {},
        }),
      )
      const res = await runCli(['--apply-proposal', proposalPath])
      expect(res.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('parseSha256Sums', () => {
  test('parses sha256sum lines with optional binary marker and ./ prefix', () => {
    const h = 'a'.repeat(64)
    const map = parseSha256Sums(`${h}  ./foo.tar.xz\n${h} *bar.zip\n`)
    expect(map.get('foo.tar.xz')).toBe(h)
    expect(map.get('bar.zip')).toBe(h)
  })
})
