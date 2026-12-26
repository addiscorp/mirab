import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { changelogProblem } from './changelog'
import {
  registryEnv,
  startRegistry,
  type FakePackage,
  type Registry,
} from './fixtures/npm-registry'
import {
  applyUpdates,
  BLOCKED_COMMENT_MARKER,
  buildSafeSavedCache,
  bunRelock,
  checkUpdates,
  combinePendingAndNewUpdates,
  compareVersions,
  DEFAULT_UPDATER_BOT_LOGIN,
  evaluatePrState,
  containerCreateArgs,
  containerRelock,
  regularFileFromTar,
  relockImage,
  RELOCK_LABEL,
  evaluatePrState as evaluatePlan,
  fetchPinnedBunIfNeeded,
  prepareLocks,
  preparedRelock,
  proposeExitCode,
  recordingRelock,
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
  parseUpdatesFromPrBody,
  relockTools,
  syncUpdatePr,
  updateChangelog,
  USER_AGENT,
  type CheckSummary,
  type ComponentUpdate,
  type HttpCache,
} from './check-updates'
import {
  checkConsistency,
  checkToolLock,
  getComponent,
  loadGuestComponents,
  parseBunLock,
} from './guest-components'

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
  | 'claude-tarball-503'
  | 'timeout-claude' = 'up-to-date'
let requests: RecordedRequest[] = []

const BUN_X64_BYTES = 'fake-bun-1.5.0-x64'
const BUN_ARM64_BYTES = 'fake-bun-1.5.0-arm64'
const BUN_DX64_BYTES = 'fake-bun-1.5.0-darwin-x64'
const BUN_DARM64_BYTES = 'fake-bun-1.5.0-darwin-arm64'
const CLAUDE_X64_BYTES = 'fake-claude-2.1.331-x64'
const CLAUDE_ARM64_BYTES = 'fake-claude-2.1.331-arm64'
const CLAUDE_TARBALL_BYTES = 'fake-claude-code-2.1.331-tgz'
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
          type: 'npm',
          package: '@anthropic-ai/claude-code',
          distTag: 'stable',
          registryUrl: `${url}/npm`,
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

      // npm (@anthropic-ai/claude-code), followed by its stable dist-tag
      if (u.pathname === '/npm/%40anthropic-ai%2Fclaude-code/stable') {
        if (mode === 'timeout-claude') {
          await new Promise((r) => setTimeout(r, 400))
          return json({ version: '2.1.331' })
        }
        if (mode === 'prerelease-and-bad-tags') {
          return json({ version: '2.2.0-beta.1' }, '"claude-beta"')
        }
        const ver = mode === 'up-to-date' ? '2.1.310' : '2.1.331'
        return json(
          {
            version: ver,
            dist: {
              tarball: `${baseUrl}/dl/claude-code-${ver}.tgz`,
              integrity: `sha512-${sha512Base64(CLAUDE_TARBALL_BYTES)}`,
              shasum: sha1Hex(CLAUDE_TARBALL_BYTES),
            },
          },
          `"claude-${ver}"`,
        )
      }
      if (u.pathname === '/dl/claude-code-2.1.331.tgz') {
        if (mode === 'claude-tarball-503') {
          return new Response('temporary outage', { status: 503 })
        }
        return new Response(CLAUDE_TARBALL_BYTES)
      }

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
  test('reports up-to-date, uses github.com/addiscorp/mirab UA, sends GITHUB_TOKEN only to api.github.com, and caches 304', async () => {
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
    expect(USER_AGENT).toBe(
      'mirab-updater (+https://github.com/addiscorp/mirab)',
    )
    expect(requests.length).toBeGreaterThan(0)
    expect(
      requests.every(
        (r) =>
          r.userAgent === 'mirab-updater (+https://github.com/addiscorp/mirab)',
      ),
    ).toBe(true)

    // Claude follows its stable dist-tag, not latest.
    expect(
      requests.some(
        (r) => r.path === '/npm/%40anthropic-ai%2Fclaude-code/stable',
      ),
    ).toBe(true)
    expect(
      requests.some(
        (r) => r.path === '/npm/%40anthropic-ai%2Fclaude-code/latest',
      ),
    ).toBe(false)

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
    // Run 1: the stable dist-tag returns 200 with ETag "claude-2.1.331", but the tarball returns 503.
    mode = 'claude-tarball-503'
    requests = []
    const inv = makeInventory(baseUrl)
    const run1 = await checkUpdates({
      lane: 'hourly',
      inventory: inv,
      fetchImpl: makeTestFetch(),
    })
    expect(run1.errors.map((e) => e.id)).toEqual(['claude'])
    // The failed component's ETag MUST NOT be stored in cache OR pendingCache!
    const claudeUrl = `${baseUrl}/npm/%40anthropic-ai%2Fclaude-code/stable`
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
      git(['config', 'user.name', DEFAULT_UPDATER_BOT_LOGIN], work)
      git(
        [
          'config',
          'user.email',
          `999999+${DEFAULT_UPDATER_BOT_LOGIN}@users.noreply.github.com`,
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
              state: 'OPEN',
              mergedAt: null,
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
  const stateIdx = args.indexOf('--state')
  const want = stateIdx >= 0 ? args[stateIdx + 1] : 'open'
  const filtered = want === 'closed'
    ? prs.filter((p) => p.state === 'CLOSED' || p.state === 'MERGED')
    : prs.filter((p) => !p.state || p.state === 'OPEN')
  console.log(JSON.stringify(filtered))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1]
  const title = args[args.indexOf('--title') + 1]
  const body = args[args.indexOf('--body') + 1]
  const num = prs.length + 100
  prs.push({ number: num, title, headRefName: head, isCrossRepository: false, state: 'OPEN', mergedAt: null, body })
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
      state?: 'OPEN' | 'CLOSED' | 'MERGED'
      mergedAt?: string | null
      body?: string
    }[] = [],
  ) {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, prefix))
    const originBare = join(dir, 'origin.git')
    const work = join(dir, 'work')
    const binDir = join(dir, 'bin')
    const ghStateFile = join(dir, 'gh-state.json')
    const ghCommentsFile = join(dir, 'gh-comments.json')
    const ghLogFile = join(dir, 'gh-calls.log')
    mkdirSync(binDir, { recursive: true })

    const gitRaw = (args: string[], cwd: string) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
      }
      return r.stdout
    }
    const git = (args: string[], cwd: string) => gitRaw(args, cwd).trim()

    git(['init', '--bare', '-b', 'main', originBare], dir)
    git(['clone', originBare, work], dir)
    git(['config', 'user.name', DEFAULT_UPDATER_BOT_LOGIN], work)
    git(
      [
        'config',
        'user.email',
        `999999+${DEFAULT_UPDATER_BOT_LOGIN}@users.noreply.github.com`,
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
    writeFileSync(ghCommentsFile, JSON.stringify({}, null, 2))
    const fakeGh = join(binDir, 'gh')
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(ghLogFile)}, JSON.stringify(args) + '\\n')
const statePath = ${JSON.stringify(ghStateFile)}
const commentsPath = ${JSON.stringify(ghCommentsFile)}
const prs = JSON.parse(readFileSync(statePath, 'utf8'))
const commentsByPr = JSON.parse(readFileSync(commentsPath, 'utf8'))
if (args[0] === 'pr' && args[1] === 'list') {
  const stateIdx = args.indexOf('--state')
  const want = stateIdx >= 0 ? args[stateIdx + 1] : 'open'
  const filtered = want === 'closed'
    ? prs.filter((p) => p.state === 'CLOSED' || p.state === 'MERGED')
    : prs.filter((p) => !p.state || p.state === 'OPEN')
  console.log(JSON.stringify(filtered))
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1]
  const title = args[args.indexOf('--title') + 1]
  const body = args[args.indexOf('--body') + 1]
  const num = prs.length + 100
  prs.push({ number: num, title, headRefName: head, isCrossRepository: false, state: 'OPEN', mergedAt: null, body })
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
if (args[0] === 'api') {
  const methodIdx = args.indexOf('-X')
  const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET'
  const endpoint = args.find((a) => a.startsWith('repos/')) ?? ''
  const fieldIdx = args.indexOf('-f')
  const bodyField = fieldIdx >= 0 ? args[fieldIdx + 1] : ''
  const body = bodyField.startsWith('body=') ? bodyField.slice(5) : ''
  const listMatch = /^repos\\/[^/]+\\/[^/]+\\/issues\\/(\\d+)\\/comments/.exec(endpoint)
  const patchMatch = /^repos\\/[^/]+\\/[^/]+\\/issues\\/comments\\/(\\d+)$/.exec(endpoint)
  if (method === 'GET' && listMatch) {
    const prNum = listMatch[1]
    const list = commentsByPr[prNum] ?? []
    console.log(JSON.stringify(args.includes('--slurp') ? [list] : list))
    process.exit(0)
  }
  if (method === 'POST' && listMatch) {
    const prNum = listMatch[1]
    const list = commentsByPr[prNum] ?? []
    const allIds = Object.values(commentsByPr).flat().map((c) => c.id)
    const nextId = allIds.length > 0 ? Math.max(...allIds) + 1 : 1
    const created = { id: nextId, body }
    list.push(created)
    commentsByPr[prNum] = list
    writeFileSync(commentsPath, JSON.stringify(commentsByPr, null, 2))
    console.log(JSON.stringify(created))
    process.exit(0)
  }
  if (method === 'PATCH' && patchMatch) {
    const cid = Number(patchMatch[1])
    for (const list of Object.values(commentsByPr)) {
      const found = list.find((c) => c.id === cid)
      if (found) {
        found.body = body
        writeFileSync(commentsPath, JSON.stringify(commentsByPr, null, 2))
        console.log(JSON.stringify(found))
        process.exit(0)
      }
    }
    process.exit(1)
  }
}
process.exit(1)
`,
    )
    chmodSync(fakeGh, 0o755)
    return {
      dir,
      originBare,
      work,
      binDir,
      ghStateFile,
      ghCommentsFile,
      ghLogFile,
      git,
      gitRaw,
    }
  }

  test('prevents duplicate PRs across hourly and daily lanes (and vice versa) without poisoning cache', () => {
    const { dir, work, binDir, ghStateFile } =
      setupBareRepoWithFakeGh('cross-lane-dedup-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')
      const claudeUrl = `${baseUrl}/npm/%40anthropic-ai%2Fclaude-code/stable`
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
      git(['config', 'user.email', 'sami@addisresearch.com'], humanClone)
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
      expect(run3.reason).toContain('non-updater commit')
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

  test('bot identity check accepts only the configured updater bot and rejects other bots and humans', () => {
    expect(
      isBotIdentity(
        'mirab-updater[bot]',
        '999999+mirab-updater[bot]@users.noreply.github.com',
      ),
    ).toBe(true)
    expect(
      isBotIdentity(
        'mirab-updater[bot]',
        'mirab-updater[bot]@users.noreply.github.com',
      ),
    ).toBe(true)
    // Other [bot] accounts must NOT count as our updater.
    expect(
      isBotIdentity(
        'github-actions[bot]',
        '41898282+github-actions[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
    expect(
      isBotIdentity(
        'claude[bot]',
        '12345+claude[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
    expect(
      isBotIdentity(
        'dependabot[bot]',
        '49699333+dependabot[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
    expect(isBotIdentity('Sami Fouad', 'sami@addisresearch.com')).toBe(false)
    expect(isBotIdentity('mirab-updater[bot]', 'spoofed@example.com')).toBe(
      false,
    )
    expect(
      isBotIdentity(
        'mirab-updater[bot]',
        'evil+mirab-updater[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
    expect(
      isBotIdentity(
        'Sami Fouad',
        '999999+mirab-updater[bot]@users.noreply.github.com',
      ),
    ).toBe(false)
    // Configurable bot login works and rejects the default when overridden.
    expect(
      isBotIdentity(
        'custom-updater[bot]',
        '777+custom-updater[bot]@users.noreply.github.com',
        'custom-updater[bot]',
      ),
    ).toBe(true)
    expect(
      isBotIdentity(
        'mirab-updater[bot]',
        '999999+mirab-updater[bot]@users.noreply.github.com',
        'custom-updater[bot]',
      ),
    ).toBe(false)
  })

  test('B1: daily PR holding claude 2.1.331 prevents hourly from opening a second PR when 2.1.335 ships, and daily bumps it next run', () => {
    const { dir, work, binDir, ghStateFile, git } =
      setupBareRepoWithFakeGh('b1-one-owner-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')
      const claudeUrl = `${baseUrl}/npm/%40anthropic-ai%2Fclaude-code/stable`

      // 1. Daily opens PR #100 carrying claude 2.1.331.
      const daily1 = syncUpdatePr(work, invPath, {
        lane: 'daily',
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
            cacheUrl: claudeUrl,
          },
        ],
        errors: [],
        cache: {},
        pendingCache: { [claudeUrl]: { etag: '"claude-2.1.331"' } },
      })
      expect(daily1.action).toBe('created')
      expect(daily1.pr).toContain('/pull/100')

      // 2. Claude 2.1.335 ships. Hourly runs next: MUST treat claude as covered
      //    by daily PR #100, skip propose in preflight, and NEVER open a second PR.
      const hourly335Summary: CheckSummary = {
        lane: 'hourly',
        checked: ['claude'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'claude',
            name: 'Claude Code',
            fromVersion: '2.1.310',
            toVersion: '2.1.335',
            sha256: { x64: CLAUDE_X64_SHA, arm64: CLAUDE_ARM64_SHA },
            digestSource: 'upstream',
            digestNotes: [],
            cacheUrl: claudeUrl,
          },
        ],
        errors: [],
        cache: { 'https://example.test/bun': { etag: '"bun-ok"' } },
        pendingCache: { [claudeUrl]: { etag: '"claude-2.1.335"' } },
      }

      const hourlyPlan = evaluatePrState(work, hourly335Summary)
      expect(hourlyPlan.hasUpdates).toBe(false)
      expect(hourlyPlan.needsRefresh).toBe(false)
      expect(hourlyPlan.skippedDuplicates).toEqual(['claude'])

      const hourlyRes = syncUpdatePr(work, invPath, hourly335Summary)
      expect(hourlyRes.action).toBe('noop')
      expect(hourlyRes.skippedDuplicates).toEqual(['claude'])

      const prsAfterHourly = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
      }[]
      expect(prsAfterHourly.length).toBe(1)

      // Skipped claude ETag is omitted from hourly's saved cache.
      const hourlySaved = buildSafeSavedCache(hourly335Summary, hourlyRes)
      expect(hourlySaved[claudeUrl]).toBeUndefined()
      expect(hourlySaved['https://example.test/bun']?.etag).toBe('"bun-ok"')

      // 3. Daily runs next with claude 2.1.335 -> bumps its own PR #100 to 2.1.335.
      const daily2 = syncUpdatePr(work, invPath, {
        ...hourly335Summary,
        lane: 'daily',
      })
      expect(daily2.action).toBe('updated')
      expect(daily2.pr).toBe('#100')
      git(['fetch', 'origin', daily1.branch!], work)
      const updatedInv = JSON.parse(
        git(
          ['show', `origin/${daily1.branch!}:guest-agent/components.json`],
          work,
        ),
      ) as GuestComponents
      expect(
        updatedInv.components.find((c) => c.id === 'claude')?.version,
      ).toBe('2.1.335')
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('B2: merging hourly PR refreshes daily PR cleanly on next run with no new updates, and skips refresh when main only changed unrelated files', () => {
    const { dir, originBare, work, binDir, ghStateFile, git, gitRaw } =
      setupBareRepoWithFakeGh('b2-refresh-pr-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      // 1. Hourly opens PR #100 (bun + claude), Daily opens PR #101 (node).
      const hourlyRes = syncUpdatePr(work, invPath, {
        lane: 'hourly',
        checked: ['bun', 'claude'],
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
            digestSource: 'upstream',
            digestNotes: [],
          },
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
      expect(hourlyRes.action).toBe('created')

      const dailyRes = syncUpdatePr(work, invPath, {
        lane: 'daily',
        checked: ['node'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'node',
            name: 'Node.js',
            fromVersion: '24.21.0',
            toVersion: '24.22.0',
            sha256: { x64: NODE_X64_SHA, arm64: NODE_ARM64_SHA },
            digestSource: 'upstream',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(dailyRes.action).toBe('created')
      const hourlyBranch = hourlyRes.branch!
      const dailyBranch = dailyRes.branch!

      // 2. Merge hourly PR #100 into main (simulating GitHub merge commit).
      const merger = join(dir, 'merger')
      git(['clone', originBare, merger], dir)
      git(['config', 'user.name', 'Sami Fouad'], merger)
      git(['config', 'user.email', 'sami@addisresearch.com'], merger)
      git(['fetch', 'origin', hourlyBranch], merger)
      git(
        ['merge', '--no-ff', '-m', 'Merge PR #100', `origin/${hourlyBranch}`],
        merger,
      )
      git(['push', 'origin', 'main'], merger)
      const mainAfterHourly = git(['rev-parse', 'HEAD'], merger)
      const mainChangelogAfterHourly = readFileSync(
        join(merger, 'CHANGELOG.md'),
        'utf8',
      )

      // Mark PR #100 as MERGED in fake gh state.
      const prs = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        state?: string
        mergedAt?: string | null
      }[]
      const pr100 = prs.find((p) => p.number === 100)!
      pr100.state = 'MERGED'
      pr100.mergedAt = '2026-12-02T10:00:00Z'
      writeFileSync(ghStateFile, JSON.stringify(prs, null, 2))

      // Confirm daily PR #101 currently conflicts with main in CHANGELOG.md.
      git(['fetch', 'origin', dailyBranch], merger)
      const preRefreshMerge = spawnSync(
        'git',
        ['merge', '--no-commit', '--no-ff', `origin/${dailyBranch}`],
        { cwd: merger, encoding: 'utf8' },
      )
      expect(preRefreshMerge.status).not.toBe(0)
      git(['merge', '--abort'], merger)

      // 3. Daily runs next with NO new updates (`updates: []`).
      const emptyDailySummary: CheckSummary = {
        lane: 'daily',
        checked: ['node'],
        upToDate: ['node'],
        skippedLocal: [],
        updates: [],
        errors: [],
        cache: {},
        pendingCache: {},
      }
      const plan = evaluatePrState(work, emptyDailySummary)
      expect(plan.hasUpdates).toBe(false)
      expect(plan.needsRefresh).toBe(true)

      const refreshed = syncUpdatePr(work, invPath, emptyDailySummary)
      expect(refreshed.action).toBe('updated')
      expect(refreshed.pr).toBe('#101')

      // 4. Refreshed daily PR #101 is based on current main, keeps all updates,
      //    preserves CHANGELOG trailing newline, and merges cleanly with zero conflicts!
      git(['fetch', 'origin', dailyBranch], merger)
      expect(git(['rev-parse', `origin/${dailyBranch}^`], merger)).toBe(
        mainAfterHourly,
      )
      const refreshedChangelog = gitRaw(
        ['show', `origin/${dailyBranch}:CHANGELOG.md`],
        merger,
      )
      expect(refreshedChangelog.endsWith('\n')).toBe(true)
      expect(refreshedChangelog).toContain('Bun (`1.4.3` -> `1.5.0`)')
      expect(refreshedChangelog).toContain(
        'Claude Code (`2.1.310` -> `2.1.331`)',
      )
      expect(refreshedChangelog).toContain('Node.js (`24.21.0` -> `24.22.0`)')
      expect(
        changelogProblem({
          changed: ['guest-agent/components.json', 'CHANGELOG.md'],
          version: '0.2.3',
          before: mainChangelogAfterHourly,
          after: refreshedChangelog,
        }),
      ).toBeUndefined()

      const postRefreshMerge = spawnSync(
        'git',
        ['merge', '--no-commit', '--no-ff', `origin/${dailyBranch}`],
        { cwd: merger, encoding: 'utf8' },
      )
      expect(postRefreshMerge.status).toBe(0)
      git(['merge', '--abort'], merger)

      // 5. When main changes an unrelated file (not CHANGELOG.md / components.json),
      //    no refresh is triggered and propose is skipped.
      writeFileSync(join(merger, 'README.md'), 'docs tweak\n')
      git(['add', 'README.md'], merger)
      git(['commit', '-m', 'docs only'], merger)
      git(['push', 'origin', 'main'], merger)

      const planAfterDocs = evaluatePrState(work, emptyDailySummary)
      expect(planAfterDocs.hasUpdates).toBe(false)
      expect(planAfterDocs.needsRefresh).toBe(false)
      const syncAfterDocs = syncUpdatePr(work, invPath, emptyDailySummary)
      expect(syncAfterDocs.action).toBe('noop')
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('never proposes a downgrade or equal version against current main', () => {
    const { dir, originBare, work, binDir, ghStateFile, git } =
      setupBareRepoWithFakeGh('no-downgrades-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      // Advance main to claude 2.1.335.
      const adv = join(dir, 'adv')
      git(['clone', originBare, adv], dir)
      git(['config', 'user.name', 'Sami Fouad'], adv)
      git(['config', 'user.email', 'sami@addisresearch.com'], adv)
      const inv = JSON.parse(
        readFileSync(join(adv, 'guest-agent/components.json'), 'utf8'),
      ) as GuestComponents
      inv.components.find((c) => c.id === 'claude')!.version = '2.1.335'
      writeFileSync(
        join(adv, 'guest-agent/components.json'),
        JSON.stringify(inv, null, 2) + '\n',
      )
      git(['add', 'guest-agent/components.json'], adv)
      git(['commit', '-m', 'bump claude to 2.1.335 on main'], adv)
      git(['push', 'origin', 'main'], adv)

      // Unit check: combinePendingAndNewUpdates drops both lower (2.1.331) and equal (2.1.335).
      expect(
        combinePendingAndNewUpdates(
          inv,
          [],
          [
            {
              id: 'claude',
              name: 'Claude Code',
              fromVersion: '2.1.310',
              toVersion: '2.1.331',
              digestSource: 'upstream',
              digestNotes: [],
            },
            {
              id: 'claude',
              name: 'Claude Code',
              fromVersion: '2.1.310',
              toVersion: '2.1.335',
              digestSource: 'upstream',
              digestNotes: [],
            },
          ],
        ),
      ).toEqual([])

      // Stale proposal (lower: 2.1.310 -> 2.1.331) -> preflight skips propose and syncUpdatePr is noop.
      const staleLower: CheckSummary = {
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
      expect(evaluatePrState(work, staleLower).hasUpdates).toBe(false)
      expect(syncUpdatePr(work, invPath, staleLower).action).toBe('noop')

      // Equal version proposal (2.1.310 -> 2.1.335) -> also noop.
      const staleEqual: CheckSummary = {
        ...staleLower,
        updates: [{ ...staleLower.updates[0]!, toVersion: '2.1.335' }],
      }
      expect(evaluatePrState(work, staleEqual).hasUpdates).toBe(false)
      expect(syncUpdatePr(work, invPath, staleEqual).action).toBe('noop')
      expect(JSON.parse(readFileSync(ghStateFile, 'utf8'))).toEqual([])

      // Mixed stale claude + valid bun -> opens PR with ONLY bun, never touching claude.
      const mixedRes = syncUpdatePr(work, invPath, {
        ...staleLower,
        checked: ['claude', 'bun'],
        updates: [
          staleLower.updates[0]!,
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
            digestSource: 'upstream',
            digestNotes: [],
          },
        ],
      })
      expect(mixedRes.action).toBe('created')
      const prs = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        title: string
        body: string
      }[]
      expect(prs.length).toBe(1)
      expect(prs[0]!.title).toBe('Guest: update bun')
      expect(prs[0]!.body).not.toContain('Claude Code')
      const branchInv = JSON.parse(
        readFileSync(invPath, 'utf8'),
      ) as GuestComponents
      expect(branchInv.components.find((c) => c.id === 'claude')?.version).toBe(
        '2.1.335',
      )
      expect(branchInv.components.find((c) => c.id === 'bun')?.version).toBe(
        '1.5.0',
      )
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('closed-unmerged lane PR suppresses reopening the same version until a newer version ships', () => {
    const { dir, work, binDir, ghStateFile, git } =
      setupBareRepoWithFakeGh('rejected-pr-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      const claude331Summary: CheckSummary = {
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
        errors: [
          {
            id: 'codex',
            name: 'Codex CLI',
            kind: 'upstream-error',
            reason: 'HTTP 503',
          },
        ],
        cache: {},
        pendingCache: {},
      }

      // 1. Hourly opens PR #100 for claude 2.1.331.
      const res1 = syncUpdatePr(work, invPath, claude331Summary)
      expect(res1.action).toBe('created')
      const closedBranch = res1.branch!

      // 2. Human closes PR #100 without merging AND deletes its remote branch.
      const prs = JSON.parse(readFileSync(ghStateFile, 'utf8')) as {
        number: number
        state?: string
        mergedAt?: string | null
        body?: string
      }[]
      prs[0]!.state = 'CLOSED'
      prs[0]!.mergedAt = null
      writeFileSync(ghStateFile, JSON.stringify(prs, null, 2))
      git(['push', 'origin', '--delete', closedBranch], work)

      // Body parser extracts the rejected version even when branch is gone.
      expect(parseUpdatesFromPrBody(prs[0]!.body)).toEqual([
        { id: 'claude', toVersion: '2.1.331' },
      ])

      // 3. Next hourly run with same claude 2.1.331 (even with another source erroring):
      //    preflight skips propose, and syncUpdatePr returns noop without reopening!
      const planHourly = evaluatePrState(work, claude331Summary)
      expect(planHourly.hasUpdates).toBe(false)
      expect(planHourly.needsRefresh).toBe(false)
      expect(planHourly.skippedRejected).toEqual(['claude'])

      const res2 = syncUpdatePr(work, invPath, claude331Summary)
      expect(res2.action).toBe('noop')
      expect(res2.skippedRejected).toEqual(['claude'])

      // Daily lane also respects the rejection for claude 2.1.331.
      const resDaily = syncUpdatePr(work, invPath, {
        ...claude331Summary,
        lane: 'daily',
      })
      expect(resDaily.action).toBe('noop')
      expect(resDaily.skippedRejected).toEqual(['claude'])
      expect(JSON.parse(readFileSync(ghStateFile, 'utf8')).length).toBe(1)

      // 4. Newer version claude 2.1.335 ships -> NOT suppressed, opens PR #101!
      const claude335Summary: CheckSummary = {
        ...claude331Summary,
        errors: [],
        updates: [{ ...claude331Summary.updates[0]!, toVersion: '2.1.335' }],
      }
      const planNewer = evaluatePrState(work, claude335Summary)
      expect(planNewer.hasUpdates).toBe(true)
      expect(planNewer.skippedRejected).toEqual([])

      const res3 = syncUpdatePr(work, invPath, claude335Summary)
      expect(res3.action).toBe('created')
      expect(res3.pr).toContain('/pull/101')
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('one lane broken components.json schema is reported and skipped without stopping the other lane', () => {
    const { dir, originBare, work, binDir, ghStateFile, git } =
      setupBareRepoWithFakeGh('broken-other-lane-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      // Daily lane has an open PR #100 whose components.json fails schema validation.
      const brokenClone = join(dir, 'broken')
      git(['clone', originBare, brokenClone], dir)
      git(['config', 'user.name', 'Sami Fouad'], brokenClone)
      git(['config', 'user.email', 'sami@addisresearch.com'], brokenClone)
      const brokenBranch = 'mirab-updater/guest-daily-20261202-090000'
      git(['checkout', '-b', brokenBranch], brokenClone)
      writeFileSync(
        join(brokenClone, 'guest-agent/components.json'),
        JSON.stringify({
          schemaVersion: 1,
          components: [{ id: 'bad', version: 'not-a-semver' }],
        }),
      )
      git(['add', 'guest-agent/components.json'], brokenClone)
      git(['commit', '-m', 'broken schema on daily PR'], brokenClone)
      git(['push', '-u', 'origin', brokenBranch], brokenClone)

      writeFileSync(
        ghStateFile,
        JSON.stringify(
          [
            {
              number: 100,
              title: 'Guest: update node',
              headRefName: brokenBranch,
              isCrossRepository: false,
              state: 'OPEN',
              mergedAt: null,
              body: 'broken daily PR',
            },
          ],
          null,
          2,
        ),
      )

      const hourlySummary: CheckSummary = {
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

      // Preflight and syncUpdatePr both succeed and report a warning about PR #100.
      const plan = evaluatePrState(work, hourlySummary)
      expect(plan.hasUpdates).toBe(true)
      expect(plan.warnings.length).toBe(1)
      expect(plan.warnings[0]).toContain('#100')

      const res = syncUpdatePr(work, invPath, hourlySummary)
      expect(res.action).toBe('created')
      expect(res.pr).toContain('/pull/101')
      expect(res.warnings?.length).toBe(1)
      expect(res.warnings?.[0]).toContain('#100')
      expect(formatStepSummary(hourlySummary, res)).toContain('### Warnings')
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('non-updater [bot] blocks lane like a person, comments once on PR and updates in place, and CHANGELOG preserves trailing newline', () => {
    const { dir, originBare, work, binDir, ghCommentsFile, git, gitRaw } =
      setupBareRepoWithFakeGh('bot-guard-comment-newline-')
    const origPath = process.env.PATH ?? ''
    try {
      process.env.PATH = `${binDir}:${origPath}`
      const invPath = join(work, 'guest-agent/components.json')

      // 1. Hourly opens PR #100 -> CHANGELOG.md keeps its trailing newline.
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
            digestSource: 'upstream',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      })
      expect(run1.action).toBe('created')
      const branch = run1.branch!
      const rawChangelog1 = gitRaw(
        ['show', `origin/${branch}:CHANGELOG.md`],
        work,
      )
      expect(rawChangelog1.endsWith('\n')).toBe(true)

      // 2. Another bot (`claude[bot]`) pushes a fix commit onto the open lane branch.
      const otherBot = join(dir, 'other-bot')
      git(['clone', originBare, otherBot], dir)
      git(['config', 'user.name', 'claude[bot]'], otherBot)
      git(
        ['config', 'user.email', '12345+claude[bot]@users.noreply.github.com'],
        otherBot,
      )
      git(['fetch', 'origin', branch], otherBot)
      git(['checkout', '-B', branch, `origin/${branch}`], otherBot)
      writeFileSync(join(otherBot, 'BOT_FIX.txt'), 'fix from claude[bot]\n')
      git(['add', 'BOT_FIX.txt'], otherBot)
      git(['commit', '-m', 'fix from claude[bot]'], otherBot)
      git(['push', 'origin', branch], otherBot)
      const commitA = git(['rev-parse', 'HEAD'], otherBot)

      const claudeSummary: CheckSummary = {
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

      // 3. Next hourly run MUST block (claude[bot] != mirab-updater[bot]) and post 1 comment.
      const blocked1 = syncUpdatePr(work, invPath, claudeSummary)
      expect(blocked1.action).toBe('blocked')
      expect(blocked1.pr).toBe('#100')
      expect(blocked1.nonBotCommits?.map((c) => c.authorName)).toEqual([
        'claude[bot]',
      ])
      git(['fetch', 'origin', branch], work)
      expect(git(['rev-parse', `origin/${branch}`], work)).toBe(commitA)

      const comments1 = JSON.parse(
        readFileSync(ghCommentsFile, 'utf8'),
      ) as Record<string, { id: number; body: string }[]>
      expect(comments1['100']?.length).toBe(1)
      expect(comments1['100']?.[0]?.body).toContain(BLOCKED_COMMENT_MARKER)
      expect(comments1['100']?.[0]?.body).toContain(commitA.slice(0, 12))
      expect(comments1['100']?.[0]?.body).toContain('claude[bot]')

      // 4. Running again while still blocked must NOT create a second comment.
      const blocked2 = syncUpdatePr(work, invPath, claudeSummary)
      expect(blocked2.action).toBe('blocked')
      const comments2 = JSON.parse(
        readFileSync(ghCommentsFile, 'utf8'),
      ) as Record<string, { id: number; body: string }[]>
      expect(comments2['100']?.length).toBe(1)

      // 5. A second commit lands -> single comment is UPDATED in place to list both commits.
      writeFileSync(join(otherBot, 'BOT_FIX2.txt'), 'second commit\n')
      git(['add', 'BOT_FIX2.txt'], otherBot)
      git(['commit', '-m', 'second fix from claude[bot]'], otherBot)
      git(['push', 'origin', branch], otherBot)
      const commitB = git(['rev-parse', 'HEAD'], otherBot)

      const blocked3 = syncUpdatePr(work, invPath, claudeSummary)
      expect(blocked3.action).toBe('blocked')
      const comments3 = JSON.parse(
        readFileSync(ghCommentsFile, 'utf8'),
      ) as Record<string, { id: number; body: string }[]>
      expect(comments3['100']?.length).toBe(1)
      expect(comments3['100']?.[0]?.body).toContain(commitA.slice(0, 12))
      expect(comments3['100']?.[0]?.body).toContain(commitB.slice(0, 12))
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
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
      needsRefresh: boolean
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
      // The relock job, when it ran: propose runs only after it succeeded.
      .replaceAll('needs.relock.result', JSON.stringify('success'))
      .replaceAll(
        'needs.check.outputs.has_updates',
        JSON.stringify(ctx.hasUpdates ? 'true' : 'false'),
      )
      .replaceAll(
        'needs.check.outputs.needs_refresh',
        JSON.stringify(ctx.needsRefresh ? 'true' : 'false'),
      )
    return Boolean(new Function(`return (${js})`)())
  }

  for (const file of [
    '.github/workflows/check-updates-hourly.yml',
    '.github/workflows/check-updates-daily.yml',
  ]) {
    test(`${file}: propose runs on updates or refresh (even on partial failure), skips when neither, configures updater bot login, and runs on its schedule`, () => {
      const text = readFileSync(join(ROOT, file), 'utf8')
      // APS 29 §6 (Sami, 2 Dec): hourly at minute 0, daily at 09:00 UTC.
      const wf = Bun.YAML.parse(text) as {
        on: { schedule?: { cron: string }[] }
      }
      expect(wf.on.schedule).toEqual([
        { cron: file.includes('hourly') ? '0 * * * *' : '0 9 * * *' },
      ])
      // Configurable updater bot login defaulting to mirab-updater[bot].
      expect(text).toContain('updater_bot_login:')
      expect(text).toContain('vars.MIRAB_UPDATER_BOT_LOGIN')
      expect(text).toContain("'mirab-updater[bot]'")
      expect(text).toContain('--updater-bot')
      expect(text).toContain('--check-pr-state')
      expect(text).not.toContain('github-actions[bot]')

      const proposeSection = text.slice(text.indexOf('\n  propose:'))
      // Hourly and daily propose jobs share a non-cancelling concurrency group
      // so the 09:00 UTC overlap cannot race gh pr list / gh pr create.
      expect(proposeSection).toContain('group: check-updates-propose')
      expect(proposeSection).toContain('cancel-in-progress: false')
      // relock and propose run on the same condition (propose also needs
      // relock to have succeeded).
      const relockSection = text.slice(
        text.indexOf('\n  relock:'),
        text.indexOf('\n  propose:'),
      )
      const relockIf = /^\s+if:\s*(.+)$/m.exec(relockSection)![1]!
      const m = /^\s+if:\s*(.+)$/m.exec(proposeSection)
      expect(m).not.toBeNull()
      const rawIf = m![1]!
      expect(rawIf.replace(" && needs.relock.result == 'success'", '')).toBe(
        relockIf,
      )

      // Must explicitly use !cancelled() (a status check function) so GitHub
      // does not prepend implicit success() and skip propose when one source fails.
      expect(rawIf).toContain('!cancelled()')
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: false,
          hasUpdates: true,
          needsRefresh: false,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'success',
          cancelled: false,
          hasUpdates: true,
          needsRefresh: false,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'success',
          cancelled: false,
          hasUpdates: false,
          needsRefresh: true,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: false,
          hasUpdates: false,
          needsRefresh: true,
        }),
      ).toBe(true)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: true,
          hasUpdates: true,
          needsRefresh: true,
        }),
      ).toBe(false)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'success',
          cancelled: false,
          hasUpdates: false,
          needsRefresh: false,
        }),
      ).toBe(false)
      expect(
        evaluateProposeIf(rawIf, {
          checkResult: 'failure',
          cancelled: false,
          hasUpdates: false,
          needsRefresh: false,
        }),
      ).toBe(false)
    })
  }

  type Step = {
    name?: string
    uses?: string
    run?: string
    env?: Record<string, string>
    if?: string
    with?: Record<string, unknown>
  }
  type Job = {
    needs?: string[]
    if?: string
    permissions?: Record<string, string>
    steps: Step[]
  }
  for (const file of [
    '.github/workflows/check-updates-hourly.yml',
    '.github/workflows/check-updates-daily.yml',
  ]) {
    test(`${file}: no artifact or Actions cache crosses jobs; the plan's Bun runs only in the relock job's container; propose runs main's Bun on sha256-checked outputs`, () => {
      const wf = Bun.YAML.parse(readFileSync(join(ROOT, file), 'utf8')) as {
        jobs: Record<string, Job>
      }
      const { check, relock, propose } = wf.jobs
      const text = (j: unknown) => JSON.stringify(j)
      const bunVersionRun = (j: Job) =>
        j.steps.find((s) => s.name?.startsWith('Read Bun version'))!.run!

      for (const job of Object.values(wf.jobs)) {
        // No GitHub artifacts (our rule) and no Actions cache: nothing a job
        // can plant reaches another.
        for (const s of job.steps)
          expect(s.uses ?? '').not.toMatch(
            /actions\/(upload-artifact|download-artifact|cache)/,
          )
        // Every Bun is main's, set up with no cache.
        for (const s of job.steps.filter((s) =>
          s.uses?.startsWith('oven-sh/setup-bun@'),
        ))
          expect(s.with?.['no-cache']).toBe(true)
        expect(bunVersionRun(job)).not.toContain('proposal')
      }
      // The check job hands the proposal and the plan on as outputs.
      expect(text(check)).toContain('--check-pr-state .cache/plan.json')
      // Relock: no secret, no token, read-only; the plan's Bun is run by
      // --prepare-locks in its container (the default sandbox).
      expect(text(relock)).not.toContain('secrets.')
      expect(relock!.permissions).toEqual({ contents: 'read' })
      // Always a throwaway hosted VM, never a host runner, and any relock
      // container left behind is removed whatever happened.
      expect((relock as unknown as { 'runs-on': string })['runs-on']).toBe(
        'ubuntu-24.04',
      )
      const sweep = relock!.steps.find((s) =>
        s.run?.includes('label=gg.addis.mirab.relock'),
      )!
      expect(sweep.if).toBe('always()')
      expect(sweep.run).toContain('docker rm -f')
      expect(
        relock!.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!
          .with?.['persist-credentials'],
      ).toBe(false)
      const prep = relock!.steps.find((s) =>
        s.run?.includes('--prepare-locks'),
      )!.run!
      expect(prep).not.toContain('--sandbox')
      expect(prep).not.toContain('--registry')
      expect(text(relock)).toContain('sha256sum -c')
      // Propose: after relock, every input re-checked by sha256 against the
      // job that declared it, and the plan and lockfiles passed on.
      expect(propose!.needs).toEqual(['check', 'relock'])
      expect(propose!.if).toContain("needs.relock.result == 'success'")
      const inputs = propose!.steps.find((s) =>
        s.name?.startsWith('Proposal, plan and lockfiles'),
      )!
      for (const name of ['PROPOSAL', 'PLAN', 'LOCKS'])
        expect(inputs.env?.[`${name}_SHA256`]).toMatch(/outputs\.\w+_sha256/)
      expect(inputs.run).toContain('sha256sum -c')
      const apply = propose!.steps.find((s) =>
        s.run?.includes('--apply-proposal'),
      )!.run!
      expect(apply).toContain('--plan .cache/plan.json')
      expect(apply).toContain('--locks .cache/locks.json')
    })
  }

  test('release.yml and promote.yml: every job that holds a key runs the pinned Bun (pinned-bun.sh), never setup-bun', () => {
    for (const file of [
      '.github/workflows/release.yml',
      '.github/workflows/promote.yml',
    ]) {
      const wf = Bun.YAML.parse(readFileSync(join(ROOT, file), 'utf8')) as {
        jobs: Record<string, Job>
      }
      const keyed = Object.values(wf.jobs).filter((j) =>
        JSON.stringify(j).includes('secrets.'),
      )
      expect(keyed.length).toBeGreaterThan(0)
      for (const j of keyed) {
        expect(
          j.steps.some((s) => s.uses?.startsWith('oven-sh/setup-bun@')),
        ).toBe(false)
        expect(
          j.steps.some((s) =>
            s.run?.includes('scripts/pinned-bun.sh "$RUNNER_TEMP/bun"'),
          ),
        ).toBe(true)
      }
      // Anywhere setup-bun is still used, nothing comes from the cache.
      for (const j of Object.values(wf.jobs))
        for (const s of j.steps.filter((s) =>
          s.uses?.startsWith('oven-sh/setup-bun@'),
        ))
          expect(s.with?.['no-cache']).toBe(true)
    }
  })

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
        type: 'npm',
        package: '@anthropic-ai/claude-code',
        distTag: 'stable',
        registryUrl: `${baseUrl}/does-not-exist`,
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
      expect(
        saved[`${baseUrl}/npm/%40anthropic-ai%2Fclaude-code/stable`]?.etag,
      ).toBe('"claude-2.1.310"')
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

describe('agent CLIs update by version and a regenerated lockfile', () => {
  // Codex and Claude Code install from guest-agent/tools/<id>/bun.lock. An
  // update is a version; the write phase bumps package.json and has Bun
  // regenerate the lockfile against the registry, here a stand-in one.
  const NEXT = '0.174.0'
  const PLATFORMS = ['linux-x64', 'linux-arm64']
  let registry: Registry
  let work = ''
  const codex = (
    version: string,
    platforms: string[],
    more: { dependencies?: Record<string, string>; scripted?: string } = {},
  ): FakePackage[] => [
    {
      name: '@openai/codex',
      version,
      json: {
        bin: { codex: 'bin/codex.js' },
        ...(more.dependencies ? { dependencies: more.dependencies } : {}),
        optionalDependencies: Object.fromEntries(
          platforms.map((p) => [
            `@openai/codex-${p}`,
            `npm:@openai/codex@${version}-${p}`,
          ]),
        ),
      },
      files: { 'bin/codex.js': '' },
    },
    ...platforms.map((p) => ({
      name: '@openai/codex',
      version: `${version}-${p}`,
      json: {
        os: [p.split('-')[0]],
        cpu: [p.split('-')[1]],
        // As the registry says it: scripts, and the manifest's flag.
        ...(more.scripted === p
          ? {
              scripts: { postinstall: 'echo ran > /dev/null' },
              hasInstallScript: true,
            }
          : {}),
      },
    })),
  ]

  beforeAll(async () => {
    mkdirSync(tmpRoot, { recursive: true })
    work = mkdtempSync(join(tmpRoot, 'tool-registry-'))
    registry = await startRegistry(work, [
      // Today's pin (relocked when only Bun moves) and the next release.
      ...codex('0.173.0', PLATFORMS),
      ...codex(NEXT, PLATFORMS),
      // A release that pulls in a dependency of its own.
      ...codex('0.175.0', PLATFORMS, { dependencies: { 'left-pad': '1.3.0' } }),
      { name: 'left-pad', version: '1.3.0' },
      // One that adds a platform, drops one, and gives one an install script.
      ...codex('0.176.0', ['linux-x64', 'linux-riscv64'], {
        scripted: 'linux-x64',
      }),
      // Claude Code at its pinned version, for a relock when Bun moves.
      {
        name: '@anthropic-ai/claude-code',
        version: '2.1.331',
        json: {
          bin: { claude: 'bin/claude.exe' },
          optionalDependencies: {
            '@anthropic-ai/claude-code-linux-x64': '2.1.331',
            '@anthropic-ai/claude-code-linux-x64-musl': '2.1.331',
          },
        },
        files: { 'bin/claude.exe': '' },
      },
      {
        name: '@anthropic-ai/claude-code-linux-x64',
        version: '2.1.331',
        json: { os: ['linux'], cpu: ['x64'], libc: ['glibc'] },
      },
      {
        name: '@anthropic-ai/claude-code-linux-x64-musl',
        version: '2.1.331',
        json: { os: ['linux'], cpu: ['x64'], libc: ['musl'] },
      },
    ])
  })
  afterAll(() => {
    registry.stop()
    rmSync(work, { recursive: true, force: true })
  })

  /** The stand-in registry, where its lockfiles resolve from. */
  const regs = () => [registry.url]
  /** Bun relocking against the stand-in registry, with its own cache. */
  const relock = (dir: string) => {
    const env = process.env
    process.env = registryEnv(registry, join(work, 'cache'))
    try {
      bunRelock(dir)
    } finally {
      process.env = env
    }
  }
  const integrity = {
    get: (v: string) => registry.integrity('@openai/codex', v),
  }
  /** The real inventory, pinning the Bun running these tests. */
  const withRunningBun = () => {
    const inv = loadGuestComponents()
    getComponent(inv, 'bun').version = process.versions.bun
    return inv
  }
  const fromRoot = (path: string) => readFileSync(join(ROOT, path), 'utf8')

  /** A checkout's worth of what checkConsistency reads. */
  function guestTree(dir: string) {
    mkdirSync(join(dir, 'guest-agent'), { recursive: true })
    for (const f of [
      'components.json',
      'Cargo.toml',
      'rootfs.Dockerfile',
      'layers.Dockerfile',
    ]) {
      cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
    }
    cpSync(join(ROOT, 'guest-agent/tools'), join(dir, 'guest-agent/tools'), {
      recursive: true,
      filter: (src) => !src.includes('node_modules'),
    })
  }

  test('the check proposes the version from the registry (stable dist-tag for Claude Code), with no digests of its own', async () => {
    const inv = loadGuestComponents()
    const seen: string[] = []
    const summary = await checkUpdates({
      lane: 'hourly',
      inventory: {
        schemaVersion: 1,
        components: [getComponent(inv, 'claude'), getComponent(inv, 'codex')],
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        seen.push(url)
        const version = url.endsWith('/%40openai%2Fcodex/latest')
          ? NEXT
          : url.endsWith('/%40anthropic-ai%2Fclaude-code/stable')
            ? '2.1.340'
            : null
        if (!version) return new Response('unexpected', { status: 404 })
        return Response.json({ version })
      }) as typeof fetch,
    })
    expect(summary.errors).toEqual([])
    expect(seen.sort()).toEqual([
      'https://registry.npmjs.org/%40anthropic-ai%2Fclaude-code/stable',
      'https://registry.npmjs.org/%40openai%2Fcodex/latest',
    ])
    expect(summary.updates).toEqual([
      {
        id: 'claude',
        name: 'Claude Code',
        fromVersion: '2.1.331',
        toVersion: '2.1.340',
        digestSource: 'lockfile',
        digestNotes: [],
      },
      {
        id: 'codex',
        name: 'Codex',
        fromVersion: '0.173.0',
        toVersion: NEXT,
        digestSource: 'lockfile',
        digestNotes: [],
      },
    ])
    expect(formatPrBody('hourly', summary.updates, [])).toContain(
      'registry integrity, regenerated bun.lock',
    )
  })

  test('syncUpdatePr bumps package.json, has Bun regenerate bun.lock, lists its packages, and opens one PR that passes --check', () => {
    const dir = mkdtempSync(join(tmpRoot, 'tool-sync-'))
    const origPath = process.env.PATH ?? ''
    try {
      const git = (args: string[], cwd: string) => {
        const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
        if (r.status !== 0) {
          throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
        }
        return r.stdout.trim()
      }
      const origin = join(dir, 'origin.git')
      const repo = join(dir, 'work')
      git(['init', '--bare', '-b', 'main', origin], dir)
      git(['clone', origin, repo], dir)
      git(['config', 'user.name', DEFAULT_UPDATER_BOT_LOGIN], repo)
      git(['config', 'user.email', 'bot@users.noreply.github.com'], repo)
      guestTree(repo)
      // A relock is done with the pinned Bun: pin the one running this test.
      writeFileSync(
        join(repo, 'guest-agent/components.json'),
        JSON.stringify(withRunningBun(), null, 2) + '\n',
      )
      writeFileSync(
        join(repo, 'package.json'),
        JSON.stringify({ name: 'mirab', version: '0.2.3' }) + '\n',
      )
      writeFileSync(
        join(repo, 'CHANGELOG.md'),
        '# Changelog\n\n## 0.2.3\n\n### Added\n\n- Initial.\n',
      )
      git(['add', '.'], repo)
      git(['commit', '-m', 'initial'], repo)
      git(['push', '-u', 'origin', 'main'], repo)

      // gh: no open or closed PRs; `pr create` records its arguments.
      const bin = join(dir, 'bin')
      mkdirSync(bin)
      const ghLog = join(dir, 'gh.log')
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(ghLog)}\ncase "$1 $2" in\n  "pr list") echo '[]' ;;\n  "pr create") echo https://github.com/addiscorp/mirab/pull/200 ;;\n  *) exit 1 ;;\nesac\n`,
      )
      chmodSync(join(bin, 'gh'), 0o755)
      process.env.PATH = `${bin}:${origPath}`

      const summary: CheckSummary = {
        lane: 'hourly',
        checked: ['codex'],
        upToDate: [],
        skippedLocal: [],
        updates: [
          {
            id: 'codex',
            name: 'Codex',
            fromVersion: '0.173.0',
            toVersion: NEXT,
            digestSource: 'lockfile',
            digestNotes: [],
          },
        ],
        errors: [],
        cache: {},
        pendingCache: {},
      }
      const res = syncUpdatePr(
        repo,
        join(repo, 'guest-agent/components.json'),
        summary,
        { relock, registries: regs() },
      )
      expect(res.action).toBe('created')

      // One commit on the lane branch: inventory, changelog, the tool's two files.
      const changed = git(
        ['diff', '--name-only', 'origin/main', 'HEAD'],
        repo,
      ).split('\n')
      expect(changed.sort()).toEqual([
        'CHANGELOG.md',
        'guest-agent/components.json',
        'guest-agent/tools/codex/bun.lock',
        'guest-agent/tools/codex/package.json',
      ])
      const pkg = JSON.parse(
        readFileSync(
          join(repo, 'guest-agent/tools/codex/package.json'),
          'utf8',
        ),
      )
      expect(pkg.dependencies).toEqual({ '@openai/codex': NEXT })
      const inv = loadGuestComponents(join(repo, 'guest-agent/components.json'))
      const codex = getComponent(inv, 'codex')
      expect(codex.version).toBe(NEXT)
      // Every package Bun locked, with the registry's integrity.
      expect(
        codex.install!.packages.map((p) => [p.name, p.version, p.integrity]),
      ).toEqual([
        ['@openai/codex', NEXT, integrity.get(NEXT)],
        ...[...PLATFORMS]
          .sort()
          .map((p) => [
            `@openai/codex-${p}`,
            `${NEXT}-${p}`,
            integrity.get(`${NEXT}-${p}`),
          ]),
      ])
      // The branch is a tree the inventory check accepts as is.
      expect(() => checkConsistency(repo, regs())).not.toThrow()
      const gh = readFileSync(ghLog, 'utf8')
      expect(gh).toContain('registry integrity, regenerated bun.lock')
      expect(gh).toContain('### Lockfiles regenerated')
      expect(gh).toContain(
        `**codex** (\`guest-agent/tools/codex/bun.lock\`, Bun ${process.versions.bun}): removed \`@openai/codex-darwin-arm64\``,
      )
    } finally {
      process.env.PATH = origPath
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('the PR body says which packages a relock added or removed, and which declare install scripts', () => {
    const base = withRunningBun()
    const next = structuredClone(base)
    const c = getComponent(next, 'codex')
    c.version = '0.176.0'
    c.install!.packages[0]!.version = '0.176.0'
    const out = relockTools(
      ROOT,
      base,
      next,
      fromRoot,
      relock,
      undefined,
      regs(),
    )
    expect(out.changes).toEqual([
      {
        id: 'codex',
        dir: 'guest-agent/tools/codex',
        bun: process.versions.bun,
        added: ['@openai/codex-linux-riscv64'],
        removed: [
          '@openai/codex-darwin-arm64',
          '@openai/codex-darwin-x64',
          '@openai/codex-linux-arm64',
          '@openai/codex-win32-arm64',
          '@openai/codex-win32-x64',
        ],
        installScripts: ['@openai/codex-linux-x64'],
      },
    ])
    const body = formatPrBody('hourly', [], [], out.changes)
    expect(body).toContain('added `@openai/codex-linux-riscv64`')
    expect(body).toContain('removed `@openai/codex-darwin-arm64`')
    expect(body).toContain(
      'declare install scripts, which do not run (no trustedDependencies): `@openai/codex-linux-x64`',
    )
    expect(body).toContain("carry Bun's own User-Agent")
  })

  test('a release that pulls in any other package is refused, not relocked', () => {
    const base = withRunningBun()
    const next = structuredClone(base)
    const c = getComponent(next, 'codex')
    c.version = '0.175.0'
    c.install!.packages[0]!.version = '0.175.0'
    expect(() =>
      relockTools(ROOT, base, next, fromRoot, relock, undefined, regs()),
    ).toThrow(/@openai\/codex now has dependencies \(left-pad\)/)
  })

  test('a Bun update relocks every tool with that Bun, and refuses another Bun', () => {
    const next = withRunningBun()
    const base = structuredClone(next)
    getComponent(base, 'bun').version = '1.0.0'
    const out = relockTools(
      ROOT,
      base,
      next,
      fromRoot,
      relock,
      undefined,
      regs(),
    )
    expect(out.files.map((f) => f.dir).sort()).toEqual([
      'guest-agent/tools/claude',
      'guest-agent/tools/codex',
    ])
    // Claude Code keeps its libc fields: the glibc and musl builds stay apart.
    const claude = getComponent(out.inventory, 'claude').install!.packages
    expect(claude.map((p) => [p.name, p.libc ?? null])).toEqual([
      ['@anthropic-ai/claude-code', null],
      ['@anthropic-ai/claude-code-linux-x64', 'glibc'],
      ['@anthropic-ai/claude-code-linux-x64-musl', 'musl'],
    ])
    // Relocking with a Bun other than the one the inventory pins is refused.
    const bumped = structuredClone(next)
    getComponent(bumped, 'bun').version = '9.9.9'
    expect(() =>
      relockTools(
        ROOT,
        next,
        bumped,
        fromRoot,
        relock,
        process.versions.bun,
        regs(),
      ),
    ).toThrow(/needs the pinned Bun 9\.9\.9, but this is Bun/)
  })

  test('relockTools leaves tools whose version did not move alone', () => {
    const inv = loadGuestComponents()
    let calls = 0
    const out = relockTools(
      ROOT,
      inv,
      inv,
      () => {
        throw new Error('read nothing')
      },
      () => {
        calls++
      },
    )
    expect(calls).toBe(0)
    expect(out.files).toEqual([])
    expect(out.inventory).toEqual(inv)
  })

  const codexTo = (v: string) => ({
    id: 'codex',
    name: 'Codex',
    fromVersion: '0.173.0',
    toVersion: v,
    digestSource: 'lockfile' as const,
    digestNotes: [],
  })

  test('the relock job makes the lockfile; the propose job commits exactly it and runs no Bun', () => {
    const base = withRunningBun()
    const next = applyUpdates(base, [codexTo(NEXT)])
    // Relock job: the target's Bun (here, the one running the tests).
    const prepared = prepareLocks(ROOT, base, next, fromRoot, relock, regs())
    expect(prepared.bun).toBe(process.versions.bun)
    const locks = Object.values(prepared.locks)
    expect(locks).toHaveLength(1)

    // Propose job: the lockfile comes from the relock job, byte for byte...
    const out = relockTools(
      ROOT,
      base,
      next,
      fromRoot,
      preparedRelock(prepared),
      prepared.bun,
      regs(),
    )
    expect(out.files.map((f) => f.lock)).toEqual(locks)
    // ...and is the one a relock with that Bun makes.
    expect(out.files).toEqual(
      relockTools(ROOT, base, next, fromRoot, relock, undefined, regs()).files,
    )
    const key = Object.keys(prepared.locks)[0]!
    const lock = prepared.locks[key]!
    const refused = (forgedLock: string, why: RegExp) =>
      expect(() =>
        relockTools(
          ROOT,
          base,
          next,
          fromRoot,
          preparedRelock({ ...prepared, locks: { [key]: forgedLock } }),
          prepared.bun,
          regs(),
        ),
      ).toThrow(why)
    // Another package in it.
    refused(
      lock.replace(
        '"packages": {',
        '"packages": {\n    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-x"],',
      ),
      /left-pad/,
    )
    // Made for another package.json (the old version), filed under this one.
    refused(
      lock.replace(`"@openai/codex": "${NEXT}"`, '"@openai/codex": "0.173.0"'),
      /was made for .*0\.173\.0.*, not package\.json's/,
    )
    // An entry resolving to a tarball URL, or from another registry.
    const entry = new RegExp(`\\["@openai/codex@${NEXT}", "[^"]*"`)
    expect(lock).toMatch(entry)
    refused(
      lock.replace(
        entry,
        '["@openai/codex@https://evil.example/codex.tgz", ""',
      ),
      /@openai\/codex resolves to .*evil\.example.*only registry packages/,
    )
    refused(
      lock.replace(entry, `["@openai/codex@${NEXT}", "https://evil.example/"`),
      /from "https:\/\/evil\.example\/"/,
    )
    // The tool resolving to another version or name than package.json pins.
    refused(
      lock.replace(entry, '["@openai/codex@0.173.0", ""'),
      /resolves @openai\/codex to "@openai\/codex@0\.173\.0", not @openai\/codex@0\.174\.0/,
    )
    refused(
      lock.replace(entry, `["evil-pkg@${NEXT}", ""`),
      /resolves @openai\/codex to "evil-pkg@0\.174\.0"/,
    )
    // Anything but one workspace, its name and dependencies, and packages.
    const asJson = (l: string) => parseBunLock(l) as Record<string, unknown>
    const edited = (f: (j: Record<string, any>) => void) => {
      const j = asJson(lock)
      f(j)
      return JSON.stringify(j, null, 2)
    }
    refused(
      edited((j) => (j.workspaces['packages/x'] = { name: 'x' })),
      /exactly one workspace/,
    )
    refused(
      edited((j) => (j.overrides = { '@openai/codex': '9.9.9' })),
      /has overrides/,
    )
    refused(
      edited((j) => (j.patchedDependencies = { x: 'p.patch' })),
      /has patchedDependencies/,
    )
    refused(
      edited((j) => (j.trustedDependencies = ['@openai/codex'])),
      /trusts @openai\/codex/,
    )
    refused(
      edited((j) => (j.workspaces[''].overrides = {})),
      /workspace has overrides/,
    )
    // A package.json the relock job made no lockfile for is refused.
    expect(() =>
      relockTools(
        ROOT,
        base,
        next,
        fromRoot,
        preparedRelock({ bun: prepared.bun, locks: {} }),
        prepared.bun,
      ),
    ).toThrow(/made no lockfile/)
    // So is a lockfile from a Bun other than the one the PR pins.
    expect(() =>
      relockTools(
        ROOT,
        base,
        next,
        fromRoot,
        preparedRelock({ ...prepared, bun: '1.0.0' }),
        '1.0.0',
      ),
    ).toThrow(/needs the pinned Bun/)
  })

  test('one relock per package.json per run (APS 29 §6)', () => {
    const locks: Record<string, string> = {}
    let calls = 0
    const once = recordingRelock((dir) => {
      calls++
      writeFileSync(join(dir, 'bun.lock'), `lock ${calls}`)
    }, locks)
    const a = mkdtempSync(join(tmpRoot, 'memo-'))
    const b = mkdtempSync(join(tmpRoot, 'memo-'))
    for (const d of [a, b]) writeFileSync(join(d, 'package.json'), '{"x":1}')
    once(a)
    once(b)
    expect(calls).toBe(1)
    expect(readFileSync(join(b, 'bun.lock'), 'utf8')).toBe('lock 1')
    rmSync(a, { recursive: true, force: true })
    rmSync(b, { recursive: true, force: true })
  })

  test('the proposed Bun runs in a container that sees nothing of the runner but what is copied in', () => {
    const argv = containerCreateArgs('img@sha256:ab', 1001, 118)
    expect(argv[0]).toBe('create')
    // No mount of any kind: package.json and the Bun go in by docker cp.
    for (const flag of ['-v', '--volume', '--mount', '--volumes-from'])
      expect(argv).not.toContain(flag)
    // The only environment: HOME. Nothing from the runner.
    const env = argv.flatMap((a, i) => (argv[i - 1] === '-e' ? [a] : []))
    expect(env).toEqual(['HOME=/tmp'])
    for (const bad of ['--env-file', '--privileged', '--pid', '--ipc'])
      expect(argv).not.toContain(bad)
    expect(argv.join(' ')).not.toMatch(/--network[= ]host|--net[= ]host/)
    for (const flag of [
      ['--cap-drop', 'ALL'],
      ['--security-opt', 'no-new-privileges'],
      ['--user', '1001:118'],
    ])
      expect(argv[argv.indexOf(flag[0]!) + 1]).toBe(flag[1])
    expect(argv.slice(-7)).toEqual([
      '/usr/local/bin/bun',
      'install',
      '--cwd',
      '/work',
      '--lockfile-only',
      '--ignore-scripts',
      '--no-progress',
    ])
  })

  test('a blocked lane exits 0 once its comment is posted, 1 when it could not say so', () => {
    expect(proposeExitCode({ action: 'blocked', commented: true })).toBe(0)
    expect(proposeExitCode({ action: 'blocked', commented: false })).toBe(1)
    expect(proposeExitCode({ action: 'blocked' })).toBe(1)
    expect(proposeExitCode({ action: 'created' })).toBe(0)
  })

  /** A lane on a git origin like addiscorp/mirab's: main pins `mainBun`;
   *  `gh` answers from `prs` (open and closed) and records what it is asked. */
  function laneFixture(mainBun: string) {
    const dir = mkdtempSync(join(tmpRoot, 'lane-'))
    const git = (args: string[], cwd: string) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
      if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
      }
      return r.stdout.trim()
    }
    const origin = join(dir, 'origin.git')
    const repo = join(dir, 'work')
    git(['init', '--bare', '-b', 'main', origin], dir)
    git(['clone', origin, repo], dir)
    git(['config', 'user.name', DEFAULT_UPDATER_BOT_LOGIN], repo)
    git(
      [
        'config',
        'user.email',
        `${DEFAULT_UPDATER_BOT_LOGIN}@users.noreply.github.com`,
      ],
      repo,
    )
    guestTree(repo)
    const inv = withRunningBun()
    getComponent(inv, 'bun').version = mainBun
    const invPath = join(repo, 'guest-agent/components.json')
    writeFileSync(invPath, JSON.stringify(inv, null, 2) + '\n')
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'mirab', version: '0.2.3' }) + '\n',
    )
    writeFileSync(
      join(repo, 'CHANGELOG.md'),
      '# Changelog\n\n## 0.2.3\n\n### Added\n\n- Initial.\n',
    )
    git(['add', '.'], repo)
    git(['commit', '-m', 'initial'], repo)
    git(['push', '-u', 'origin', 'main'], repo)
    const prs = { open: [] as object[], closed: [] as object[] }
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const ghLog = join(dir, 'gh.log')
    const prsPath = join(dir, 'prs.json')
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
echo "$*" >> ${JSON.stringify(ghLog)}
case "$1 $2 $3 $4" in
  "pr list --state open") bun -e 'console.log(JSON.stringify(require(${JSON.stringify(prsPath)}).open))' ;;
  "pr list --state closed") bun -e 'console.log(JSON.stringify(require(${JSON.stringify(prsPath)}).closed))' ;;
  "pr create"*) echo https://github.com/addiscorp/mirab/pull/300 ;;
  "pr edit"*) ;;
  *) exit 1 ;;
esac
`,
    )
    chmodSync(join(bin, 'gh'), 0o755)
    /** A lane branch the updater pushed, moving `updates` on main. */
    const laneBranch = (name: string, updates: ComponentUpdate[]) => {
      git(['checkout', '-q', '-b', name, 'origin/main'], repo)
      writeFileSync(
        invPath,
        JSON.stringify(applyUpdates(inv, updates), null, 2) + '\n',
      )
      git(['commit', '-q', '-am', `lane ${name}`], repo)
      git(['push', '-q', 'origin', name], repo)
      git(['checkout', '-q', 'main'], repo)
    }
    return {
      dir,
      repo,
      invPath,
      inv,
      git,
      prs,
      ghLog,
      writePrs: () => writeFileSync(prsPath, JSON.stringify(prs)),
      laneBranch,
      path: `${bin}:${process.env.PATH ?? ''}`,
    }
  }
  const versionsOf = (inv: { components: { id: string; version: string }[] }) =>
    Object.fromEntries(inv.components.map((c) => [c.id, c.version]))
  const bunTo = (from: string, to: string): ComponentUpdate => ({
    id: 'bun',
    name: 'Bun',
    fromVersion: from,
    toVersion: to,
    digestSource: 'upstream',
    digestNotes: [],
  })
  const proposalOf = (updates: ComponentUpdate[]): CheckSummary => ({
    lane: 'hourly',
    checked: updates.map((u) => u.id),
    upToDate: [],
    skippedLocal: [],
    updates,
    errors: [],
    cache: {},
    pendingCache: {},
  })

  test("scenario A: the lane PR already moves Bun and the proposal does not: relock and propose both use the lane PR's Bun", () => {
    const running = process.versions.bun
    const lane = laneFixture('1.0.0')
    const origPath = process.env.PATH
    try {
      // The open hourly PR moves Bun 1.0.0 -> the running Bun.
      const branch = 'mirab-updater/guest-hourly-20261202-000000'
      lane.laneBranch(branch, [bunTo('1.0.0', running)])
      lane.prs.open.push({
        number: 7,
        title: 'Update Bun',
        headRefName: branch,
        isCrossRepository: false,
        state: 'OPEN',
        body: '',
      })
      lane.writePrs()
      process.env.PATH = lane.path
      // Bun answered 304 this hour: the proposal is codex alone.
      const proposal = proposalOf([codexTo(NEXT)])
      // Check job: the plan pins the lane PR's Bun.
      const plan = evaluatePlan(lane.repo, proposal)
      expect(getComponent(plan.target!, 'bun').version).toBe(running)
      expect(getComponent(plan.target!, 'codex').version).toBe(NEXT)
      // Relock job: that Bun, from main at the plan's commit.
      const main = loadGuestComponents(lane.invPath)
      const read = (p: string) =>
        lane.git(['show', `${plan.mainSha}:${p}`], lane.repo) + '\n'
      const prepared = prepareLocks(
        lane.repo,
        main,
        plan.target!,
        read,
        relock,
        regs(),
      )
      expect(prepared.bun).toBe(running)
      // Propose: exactly that target, the relock job's lockfiles, no Bun run.
      const res = syncUpdatePr(lane.repo, lane.invPath, proposal, {
        relock: preparedRelock(prepared),
        bunVersion: prepared.bun,
        expectTarget: plan.target!,
        registries: regs(),
      })
      expect(res.action).toBe('updated')
      expect(versionsOf(loadGuestComponents(lane.invPath))).toEqual(
        versionsOf(plan.target!),
      )
      for (const tool of ['claude', 'codex'])
        expect(Object.values(prepared.locks)).toContain(
          readFileSync(
            join(lane.repo, `guest-agent/tools/${tool}/bun.lock`),
            'utf8',
          ),
        )
    } finally {
      process.env.PATH = origPath
      rmSync(lane.dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('scenario B: a Bun a person rejected is dropped from the plan, never fetched or run, and the lane still proposes', async () => {
    const running = process.versions.bun
    const lane = laneFixture(running)
    const origPath = process.env.PATH
    try {
      // A person closed the PR that moved Bun to 9.9.9, unmerged.
      const rejected = 'mirab-updater/guest-hourly-20261201-000000'
      lane.laneBranch(rejected, [bunTo(running, '9.9.9')])
      lane.prs.closed.push({
        number: 6,
        title: 'Update Bun',
        headRefName: rejected,
        isCrossRepository: false,
        state: 'CLOSED',
        mergedAt: null,
        body: '',
      })
      lane.writePrs()
      process.env.PATH = lane.path
      const proposal = proposalOf([bunTo(running, '9.9.9'), codexTo(NEXT)])
      const plan = evaluatePlan(lane.repo, proposal)
      expect(plan.skippedRejected).toEqual(['bun'])
      expect(getComponent(plan.target!, 'bun').version).toBe(running)
      // The relock job fetches the plan's Bun only: never the rejected one.
      const main = loadGuestComponents(lane.invPath)
      const asked: string[] = []
      await expect(
        fetchPinnedBunIfNeeded(
          main,
          plan.target!,
          join(lane.dir, 'bun'),
          (async (url: string) => {
            asked.push(String(url))
            return new Response('not bun')
          }) as unknown as typeof fetch,
        ),
      ).rejects.toThrow(/sha256 .* is not the pinned/)
      expect(asked).toEqual([
        `https://github.com/oven-sh/bun/releases/download/bun-v${running}/bun-linux-x64.zip`,
      ])
      const read = (p: string) =>
        lane.git(['show', `${plan.mainSha}:${p}`], lane.repo) + '\n'
      const prepared = prepareLocks(
        lane.repo,
        main,
        plan.target!,
        read,
        relock,
        regs(),
      )
      const res = syncUpdatePr(lane.repo, lane.invPath, proposal, {
        relock: preparedRelock(prepared),
        bunVersion: prepared.bun,
        expectTarget: plan.target!,
        registries: regs(),
      })
      expect(res.action).toBe('created')
      expect(versionsOf(loadGuestComponents(lane.invPath))).toEqual(
        versionsOf(plan.target!),
      )
    } finally {
      process.env.PATH = origPath
      rmSync(lane.dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('propose stops, committing nothing, when the lane is not what the check job planned', () => {
    const lane = laneFixture(process.versions.bun)
    const origPath = process.env.PATH
    try {
      lane.writePrs()
      process.env.PATH = lane.path
      const proposal = proposalOf([codexTo(NEXT)])
      const plan = evaluatePlan(lane.repo, proposal)
      const stale = applyUpdates(plan.target!, [codexTo('0.176.0')])
      expect(() =>
        syncUpdatePr(lane.repo, lane.invPath, proposal, {
          relock,
          registries: regs(),
          expectTarget: stale,
        }),
      ).toThrow(/not what the check job planned/)
      expect(lane.git(['branch', '--list', 'mirab-updater/*'], lane.repo)).toBe(
        '',
      )
    } finally {
      process.env.PATH = origPath
      rmSync(lane.dir, { recursive: true, force: true })
    }
  }, 60_000)

  test("the --prepare-locks CLI relocks the plan's target from main at the plan's commit", async () => {
    const mainSha = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).stdout.trim()
    const main = JSON.parse(
      spawnSync('git', ['show', `${mainSha}:guest-agent/components.json`], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout,
    )
    getComponent(main, 'bun').version = process.versions.bun
    const target = applyUpdates(main, [codexTo(NEXT)])
    const work = mkdtempSync(join(tmpRoot, 'cli-locks-'))
    const planPath = join(work, 'plan.json')
    writeFileSync(
      planPath,
      JSON.stringify({
        hasUpdates: true,
        needsRefresh: false,
        mainSha,
        target,
        skippedDuplicates: [],
        skippedRejected: [],
        warnings: [],
      }),
    )
    const out = join(work, 'locks.json')
    const proc = Bun.spawn(
      [
        'bun',
        join(ROOT, 'scripts/check-updates.ts'),
        '--prepare-locks',
        planPath,
        '--out',
        out,
        '--sandbox',
        'none',
        '--registry',
        registry.url,
      ],
      {
        cwd: ROOT,
        env: registryEnv(registry, join(work, 'cache')),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    expect(stdout).toContain(`relocked with Bun ${process.versions.bun}`)
    const prepared = JSON.parse(readFileSync(out, 'utf8'))
    // What propose accepts: the codex lockfile for exactly that package.json.
    const committed = relockTools(
      ROOT,
      main,
      target,
      (p) =>
        spawnSync('git', ['show', `${mainSha}:${p}`], {
          cwd: ROOT,
          encoding: 'utf8',
        }).stdout,
      preparedRelock(prepared),
      prepared.bun,
      regs(),
    )
    expect(committed.files.map((f) => f.dir)).toContain(
      'guest-agent/tools/codex',
    )
    // Without a target, it refuses.
    writeFileSync(planPath, JSON.stringify({ hasUpdates: true }))
    const bad = Bun.spawnSync(
      [
        'bun',
        join(ROOT, 'scripts/check-updates.ts'),
        '--prepare-locks',
        planPath,
        '--out',
        out,
      ],
      { cwd: ROOT },
    )
    expect(bad.exitCode).toBe(1)
    rmSync(work, { recursive: true, force: true })
  }, 60_000)
})

describe('the relock container: what comes out, and what it leaves', () => {
  const tmp = join(ROOT, '.tmp')
  /** A tar of `name` in `dir`, as `docker cp … -` streams it. */
  const tarOf = (dir: string, name: string) => {
    const r = spawnSync('tar', ['-cf', '-', '-C', dir, name], {
      maxBuffer: 64 << 20,
      // macOS tar adds AppleDouble entries without this.
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    expect(r.status).toBe(0)
    return r.stdout as Buffer
  }

  test('only a regular file under the cap comes out of the tar, and a refusal never quotes it', () => {
    mkdirSync(tmp, { recursive: true })
    const dir = mkdtempSync(join(tmp, 'tar-'))
    try {
      writeFileSync(join(dir, 'bun.lock'), '{"lockfileVersion":1}')
      expect(regularFileFromTar(tarOf(dir, 'bun.lock'), 1024).toString()).toBe(
        '{"lockfileVersion":1}',
      )
      // A link to a file on the runner: refused, its content never read.
      const secret = join(dir, 'secret')
      writeFileSync(secret, 'CANARY_host_only_secret')
      rmSync(join(dir, 'bun.lock'))
      symlinkSync(secret, join(dir, 'bun.lock'))
      expect(() => regularFileFromTar(tarOf(dir, 'bun.lock'), 1024)).toThrow(
        /not a regular file/,
      )
      rmSync(join(dir, 'bun.lock'))
      symlinkSync('/dev/zero', join(dir, 'bun.lock'))
      expect(() => regularFileFromTar(tarOf(dir, 'bun.lock'), 1024)).toThrow(
        /not a regular file/,
      )
      // Over the cap.
      rmSync(join(dir, 'bun.lock'))
      writeFileSync(join(dir, 'bun.lock'), Buffer.alloc(4096, 0x41))
      expect(() => regularFileFromTar(tarOf(dir, 'bun.lock'), 1024)).toThrow(
        /over 1024 bytes/,
      )
      // A lockfile that doesn't parse: the error doesn't quote it.
      expect(() => parseBunLock('CANARY_host_only_secret')).toThrow(
        /^not a bun\.lock: it does not parse as JSON$/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const docker = spawnSync('docker', ['info'], { timeout: 20_000 })
  const withDocker = docker.status === 0 ? test : test.skip
  const image = relockImage(loadGuestComponents())
  /** A hostile stand-in for Bun: a script the container runs as `bun`. */
  function hostileBun(script: string) {
    mkdirSync(tmp, { recursive: true })
    const dir = mkdtempSync(join(tmp, 'hostile-'))
    const bun = join(dir, 'bun')
    writeFileSync(bun, `#!/bin/sh\n${script}\n`)
    chmodSync(bun, 0o755)
    const work = join(dir, 'work')
    mkdirSync(work)
    writeFileSync(join(work, 'package.json'), '{}')
    return { dir, bun, work }
  }
  const labelled = () =>
    spawnSync('docker', ['ps', '-aq', '--filter', `label=${RELOCK_LABEL}`], {
      encoding: 'utf8',
    }).stdout.trim()

  withDocker(
    'a Bun that writes bun.lock as a link to a runner file, or as /dev/zero, or huge, is refused and nothing is read',
    () => {
      const canary = join(tmp, `canary-${process.pid}`)
      mkdirSync(tmp, { recursive: true })
      writeFileSync(canary, 'CANARY_host_only_secret')
      try {
        for (const [script, why] of [
          [`ln -s ${canary} /work/bun.lock`, /not a regular file/],
          ['ln -s /dev/zero /work/bun.lock', /not a regular file/],
          ['head -c 3000000 /dev/zero > /work/bun.lock', /over 2097152 bytes/],
        ] as const) {
          const h = hostileBun(script)
          try {
            let err: Error | undefined
            try {
              containerRelock(h.bun, image)(h.work)
            } catch (e) {
              err = e as Error
            }
            expect(err?.message).toMatch(why)
            expect(err?.message).not.toContain('CANARY')
            expect(existsSync(join(h.work, 'bun.lock'))).toBe(false)
          } finally {
            rmSync(h.dir, { recursive: true, force: true })
          }
        }
        expect(labelled()).toBe('')
      } finally {
        rmSync(canary, { force: true })
      }
    },
    180_000,
  )

  withDocker(
    'a relock that runs past its time limit is killed and its container removed',
    () => {
      const h = hostileBun('sleep 600')
      try {
        const started = Date.now()
        expect(() =>
          containerRelock(h.bun, image, { timeoutMs: 3_000 })(h.work),
        ).toThrow(
          /docker start failed \(.*ETIMEDOUT|docker start failed \(.*timed out/i,
        )
        expect(Date.now() - started).toBeLessThan(60_000)
        expect(labelled()).toBe('')
      } finally {
        rmSync(h.dir, { recursive: true, force: true })
      }
    },
    120_000,
  )

  withDocker(
    'SIGTERM to the relocking script removes its container',
    async () => {
      const h = hostileBun('sleep 600')
      try {
        const child = Bun.spawn(
          [
            'bun',
            '-e',
            `const m = await import(${JSON.stringify(join(ROOT, 'scripts/check-updates.ts'))})
             m.containerRelock(process.argv[1], process.argv[2])(process.argv[3])`,
            h.bun,
            image,
            h.work,
          ],
          { stdout: 'ignore', stderr: 'ignore', env: process.env },
        )
        // Wait for the container to be running.
        const deadline = Date.now() + 90_000
        while (
          !spawnSync(
            'docker',
            [
              'ps',
              '-q',
              '--filter',
              `label=${RELOCK_LABEL}`,
              '--filter',
              'status=running',
            ],
            { encoding: 'utf8' },
          ).stdout.trim()
        ) {
          if (Date.now() > deadline) throw new Error('the container never ran')
          await Bun.sleep(500)
        }
        child.kill('SIGTERM')
        await child.exited
        const gone = Date.now() + 30_000
        while (labelled() && Date.now() < gone) await Bun.sleep(500)
        expect(labelled()).toBe('')
      } finally {
        rmSync(h.dir, { recursive: true, force: true })
      }
    },
    180_000,
  )
})
