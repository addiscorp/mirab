import { describe, expect, test } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  bunPackageSpec,
  checkConsistency,
  dockerBuildArgs,
  getComponent,
  kernelSpec,
  loadGuestComponents,
  lockedPackages,
  parseDpkgList,
  PLAIN_SEMVER_RE,
  publishedInventory,
  toolSpecs,
  type GuestComponents,
} from './guest-components'

const ROOT = join(import.meta.dir, '..')
const tmpRoot = join(ROOT, '.tmp')
const HEX64 = /^[0-9a-f]{64}$/

/** A copy of what checkConsistency reads, to break one thing in. */
function guestCopy(prefix: string): string {
  mkdirSync(tmpRoot, { recursive: true })
  const dir = mkdtempSync(join(tmpRoot, prefix))
  mkdirSync(join(dir, 'guest-agent'), { recursive: true })
  for (const f of ['components.json', 'Cargo.toml', 'rootfs.Dockerfile']) {
    cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
  }
  for (const t of toolSpecs(loadGuestComponents())) {
    mkdirSync(join(dir, t.install.dir), { recursive: true })
    for (const f of ['package.json', 'bun.lock']) {
      cpSync(join(ROOT, t.install.dir, f), join(dir, t.install.dir, f))
    }
  }
  return dir
}
const writeInventory = (dir: string, inv: GuestComponents) =>
  writeFileSync(
    join(dir, 'guest-agent/components.json'),
    JSON.stringify(inv, null, 2) + '\n',
  )
const edit = (dir: string, path: string, f: (s: string) => string) => {
  const p = join(dir, path)
  writeFileSync(p, f(readFileSync(p, 'utf8')))
}

describe('guest-agent/components.json inventory', () => {
  test('validates cleanly, pins digests, and supplies build args without hardcoding today’s versions', () => {
    expect(() => checkConsistency(ROOT)).not.toThrow()
    const inv = loadGuestComponents()
    const args = dockerBuildArgs(inv)
    const ubuntu = getComponent(inv, 'ubuntu')
    const bun = getComponent(inv, 'bun')
    const node = getComponent(inv, 'node')

    expect(args.BASE_IMAGE).toMatch(/^ubuntu:24\.04@sha256:[0-9a-f]{64}$/)
    expect(args.BASE_IMAGE).toBe(
      `${ubuntu.image}@sha256:${ubuntu.sha256?.index}`,
    )
    expect(args.BASE_PACKAGES).toContain('ca-certificates')
    expect(args.BUN_VERSION).toBe(bun.version)
    expect(args.BUN_VERSION).toMatch(PLAIN_SEMVER_RE)
    expect(args.BUN_SHA256_X64).toMatch(HEX64)
    expect(args.BUN_SHA256_ARM64).toMatch(HEX64)
    expect(args.NODE_VERSION).toBe(node.version)
    expect(args.NODE_VERSION).toMatch(PLAIN_SEMVER_RE)
    // The agent CLIs come from their lockfiles, never from build args.
    expect(Object.keys(args).filter((k) => /^(CLAUDE|CODEX)_/.test(k))).toEqual(
      [],
    )

    const kernel = kernelSpec(inv)
    expect(kernel.version).toMatch(PLAIN_SEMVER_RE)
    expect(kernel.sha256).toMatch(HEX64)

    for (const platform of [
      'linux-x64',
      'darwin-x64',
      'darwin-arm64',
    ] as const) {
      const spec = bunPackageSpec(inv, platform)
      expect(spec.version).toBe(bun.version)
      expect(spec.sha256).toMatch(HEX64)
      expect(spec.zipName).toMatch(/^bun-/)
    }

    // Single source: scripts/bun.json is gone and build scripts read the inventory.
    expect(existsSync(join(ROOT, 'scripts/bun.json'))).toBe(false)
    const pkgSh = readFileSync(join(ROOT, 'scripts/package.sh'), 'utf8')
    expect(pkgSh).toContain('guest-agent/components.json')
    expect(pkgSh).not.toContain('scripts/bun.json')

    // build-vm-guest.sh assigns before eval so a failing bun stops the build.
    const guestSh = readFileSync(
      join(ROOT, 'scripts/build-vm-guest.sh'),
      'utf8',
    )
    expect(guestSh).not.toContain('eval "$(bun')
    expect(guestSh).toContain('guest-components.ts" --shell')
    // It copies in each tool's lockfile, checks the tools, lists dpkg.
    expect(guestSh).toContain('guest-components.ts" --tools')
    expect(guestSh).toContain('guest-agent/tools-check.sh')
    expect(guestSh).toContain("dpkg-query -W -f='${Package}\\t${Version}\\n'")
  })

  test('Claude Code and Codex install with their own npm packages, pinned by bun.lock, and nothing runs at install', () => {
    const inv = loadGuestComponents()
    const tools = toolSpecs(inv)
    expect(tools.map((t) => t.id).sort()).toEqual(['claude', 'codex'])

    const claude = getComponent(inv, 'claude')
    expect(claude.lane).toBe('hourly')
    expect(claude.sha256).toBeUndefined()
    expect(claude.upstream).toEqual({
      type: 'npm',
      package: '@anthropic-ai/claude-code',
      distTag: 'stable',
    })
    const codex = getComponent(inv, 'codex')
    expect(codex.lane).toBe('hourly')
    expect(codex.sha256).toBeUndefined()
    expect(codex.upstream).toEqual({ type: 'npm', package: '@openai/codex' })

    for (const t of tools) {
      const pkgs = t.install.packages
      // The top package at the inventory's version, then every platform
      // package, each with the registry's sha512.
      expect(pkgs[0]).toMatchObject({ package: t.package, version: t.version })
      for (const p of pkgs) expect(p.integrity).toMatch(/^sha512-/)
      for (const cpu of ['x64', 'arm64']) {
        expect(pkgs.some((p) => p.os === 'linux' && p.cpu === cpu)).toBe(true)
      }
      // No install script runs: none is trusted (Bun links Claude Code's
      // native binary itself instead of running its postinstall).
      expect(t.install.trustedDependencies).toEqual([])
      expect(t.install.prefix).toBe(`/opt/tools/${t.id}`)
    }
    // Codex's platform packages are aliases of @openai/codex itself.
    const codexLinux = getComponent(inv, 'codex').install!.packages.find(
      (p) => p.name === '@openai/codex-linux-x64',
    )
    expect(codexLinux).toMatchObject({
      package: '@openai/codex',
      version: `${codex.version}-linux-x64`,
    })
    // Claude Code's glibc and musl builds are told apart by libc, so a glibc
    // image installs only the glibc one.
    const claudePkgs = claude.install!.packages
    expect(
      claudePkgs.find((p) => p.name === '@anthropic-ai/claude-code-linux-x64'),
    ).toMatchObject({ libc: 'glibc' })
    expect(
      claudePkgs.find(
        (p) => p.name === '@anthropic-ai/claude-code-linux-x64-musl',
      ),
    ).toMatchObject({ libc: 'musl' })
    expect(claudePkgs[0]!.hasInstallScript).toBe(true)

    // The inventory lists exactly what the lockfiles hold (one reader).
    for (const t of tools) {
      expect(
        lockedPackages(
          readFileSync(join(ROOT, t.install.dir, 'bun.lock'), 'utf8'),
          t.package,
        ),
      ).toEqual(t.install.packages)
    }
  })

  test('the Dockerfile installs each tool from its lockfile, or the check refuses', () => {
    const dockerfile = readFileSync(
      join(ROOT, 'guest-agent/rootfs.Dockerfile'),
      'utf8',
    )
    for (const id of ['claude', 'codex']) {
      expect(dockerfile).toContain(
        `COPY tools/${id}/package.json tools/${id}/bun.lock /opt/tools/${id}/`,
      )
      expect(dockerfile).toContain(
        `ln -s /opt/tools/${id}/node_modules/.bin/${id} /usr/local/bin/${id}`,
      )
    }
    // Nothing copied out of release archives any more.
    expect(dockerfile).not.toContain('downloads.claude.ai')
    expect(dockerfile).not.toContain('openai/codex/releases')

    const cases: [string, (d: string) => void, RegExp][] = [
      [
        'no COPY of the lockfile',
        (d) =>
          edit(d, 'guest-agent/rootfs.Dockerfile', (s) =>
            s.replace(
              'COPY tools/codex/package.json tools/codex/bun.lock /opt/tools/codex/',
              'COPY tools/codex/package.json /opt/tools/codex/',
            ),
          ),
        /must COPY tools\/codex\/package\.json tools\/codex\/bun\.lock/,
      ],
      [
        'an install that may rewrite the lockfile',
        (d) =>
          edit(d, 'guest-agent/rootfs.Dockerfile', (s) =>
            s.replace(
              'bun install --frozen-lockfile --production --no-progress \\\n && rm -rf /tmp/bun-cache \\\n && ln -s /opt/tools/claude',
              'bun install --production --no-progress \\\n && rm -rf /tmp/bun-cache \\\n && ln -s /opt/tools/claude',
            ),
          ),
        /must include 'bun install --frozen-lockfile --production'/,
      ],
      [
        'install scripts turned off',
        (d) =>
          edit(d, 'guest-agent/rootfs.Dockerfile', (s) =>
            s.replace(
              'bun install --frozen-lockfile --production --no-progress \\\n && rm -rf /tmp/bun-cache \\\n && ln -s /opt/tools/codex',
              'bun install --frozen-lockfile --production --ignore-scripts \\\n && rm -rf /tmp/bun-cache \\\n && ln -s /opt/tools/codex',
            ),
          ),
        /changes what its lockfile says/,
      ],
      [
        'a tool directory the inventory does not list',
        (d) => {
          mkdirSync(join(d, 'guest-agent/tools/agy'))
          edit(
            d,
            'guest-agent/rootfs.Dockerfile',
            (s) => s + 'COPY tools/agy/package.json /opt/tools/agy/\n',
          )
        },
        /tools\/agy/,
      ],
    ]
    for (const [, breakIt, error] of cases) {
      const dir = guestCopy('inv-dockerfile-')
      try {
        expect(() => checkConsistency(dir)).not.toThrow()
        breakIt(dir)
        expect(() => checkConsistency(dir)).toThrow(error)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  test('a tool’s version, package.json, bun.lock and inventory list must agree', () => {
    const inv = loadGuestComponents()
    const cases: [string, (d: string) => void, RegExp][] = [
      [
        'package.json bumped without a new lockfile',
        (d) =>
          edit(d, 'guest-agent/tools/codex/package.json', (s) =>
            s.replace('"0.173.0"', '"0.174.0"'),
          ),
        /depends on .*0\.174\.0.*expected exactly/,
      ],
      [
        'package.json and inventory bumped, lockfile not',
        (d) => {
          edit(d, 'guest-agent/tools/codex/package.json', (s) =>
            s.replace('"0.173.0"', '"0.174.0"'),
          )
          const next = structuredClone(inv)
          const c = getComponent(next, 'codex')
          c.version = '0.174.0'
          c.install!.packages[0]!.version = '0.174.0'
          writeInventory(d, next)
        },
        /bun\.lock was made for .*0\.173\.0/,
      ],
      [
        'the inventory leaves out a locked package',
        (d) => {
          const next = structuredClone(inv)
          const c = getComponent(next, 'claude')
          c.install!.packages = c.install!.packages.filter(
            (p) => !p.name.endsWith('linux-arm64'),
          )
          writeInventory(d, next)
        },
        /claude\.install\.packages differs from guest-agent\/tools\/claude\/bun\.lock/,
      ],
      [
        'a package trusted to run its install script without the inventory saying so',
        (d) =>
          edit(d, 'guest-agent/tools/claude/package.json', (s) =>
            s.replace(
              /\n}\n$/,
              ',\n  "trustedDependencies": ["@anthropic-ai/claude-code"]\n}\n',
            ),
          ),
        /trusts .*claude-code.* but components\.json lists \[\]/,
      ],
      [
        'Ubuntu packages written into the repo inventory',
        (d) => {
          const next = structuredClone(inv)
          getComponent(next, 'ubuntu').installed = {
            x64: [{ package: 'bash', version: '5' }],
          }
          writeInventory(d, next)
        },
        /installed is written at release/,
      ],
    ]
    for (const [, breakIt, error] of cases) {
      const dir = guestCopy('inv-tool-')
      try {
        breakIt(dir)
        expect(() => checkConsistency(dir)).toThrow(error)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    // A tool entry that keeps a digest map of its own, or whose top package
    // is another version, does not load.
    const dir = guestCopy('inv-tool-load-')
    try {
      const p = join(dir, 'guest-agent/components.json')
      const withSha = structuredClone(inv)
      getComponent(withSha, 'codex').sha256 = { x64: 'a'.repeat(64) }
      writeFileSync(p, JSON.stringify(withSha))
      expect(() => loadGuestComponents(p)).toThrow(/not a sha256 map/)
      const otherVersion = structuredClone(inv)
      getComponent(otherVersion, 'claude').version = '2.1.332'
      writeFileSync(p, JSON.stringify(otherVersion))
      expect(() => loadGuestComponents(p)).toThrow(
        /is @anthropic-ai\/claude-code@2\.1\.332 but its locked packages start with @anthropic-ai\/claude-code@2\.1\.331/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the image refuses to build without Codex or Claude Code', () => {
    for (const id of ['codex', 'claude']) {
      const inv = loadGuestComponents()
      const without = structuredClone(inv)
      without.components = without.components.filter((c) => c.id !== id)
      expect(() => dockerBuildArgs(without)).toThrow(
        new RegExp(`missing component '${id}'`),
      )
    }
  })

  test('the published inventory adds each image’s Ubuntu packages with their versions', () => {
    const inv = loadGuestComponents()
    const x64 = 'bash\t5.2.21-2ubuntu4\ngit\t1:2.43.0-1ubuntu7.3\n'
    const arm64 = 'git\t1:2.43.0-1ubuntu7.3\nbash\t5.2.21-2ubuntu4\n'
    const published = publishedInventory(inv, { x64, arm64 })
    const ubuntu = getComponent(published, 'ubuntu')
    expect(ubuntu.installed).toEqual({
      arm64: [
        { package: 'bash', version: '5.2.21-2ubuntu4' },
        { package: 'git', version: '1:2.43.0-1ubuntu7.3' },
      ],
      x64: [
        { package: 'bash', version: '5.2.21-2ubuntu4' },
        { package: 'git', version: '1:2.43.0-1ubuntu7.3' },
      ],
    })
    // Everything else is the repo's inventory, unchanged.
    expect({
      ...published,
      components: published.components.map(({ installed: _, ...c }) => c),
    }).toEqual(inv)
    expect(() => parseDpkgList('')).toThrow(/empty/)
    expect(() => parseDpkgList('bash 5.2\n')).toThrow(/cannot read/)
  })

  test('passes when a component version is bumped in components.json', () => {
    const dir = guestCopy('inv-bump-')
    try {
      const bumped = structuredClone(loadGuestComponents())
      bumped.components.find((c) => c.id === 'node')!.version = '24.99.0'
      writeInventory(dir, bumped)
      expect(() => checkConsistency(dir)).not.toThrow()
      const args = dockerBuildArgs(
        loadGuestComponents(join(dir, 'guest-agent/components.json')),
      )
      expect(args.NODE_VERSION).toBe('24.99.0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects pre-release and non-numeric version strings in components.json', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-prerelease-'))
    try {
      for (const bad of ['2.0.0-rc.1', '2.2.0-beta.1', 'canary', 'latest']) {
        const inv = loadGuestComponents()
        const broken = structuredClone(inv)
        broken.components.find((c) => c.id === 'claude')!.version = bad
        const p = join(dir, 'components.json')
        writeFileSync(p, JSON.stringify(broken, null, 2))
        expect(() => loadGuestComponents(p)).toThrow(/plain release version/)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects a component placed in the wrong update lane', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-lane-'))
    try {
      const inv = loadGuestComponents()
      const broken = structuredClone(inv)
      broken.components.find((c) => c.id === 'bun')!.lane = 'daily'
      const p = join(dir, 'components.json')
      writeFileSync(p, JSON.stringify(broken, null, 2))
      expect(() => loadGuestComponents(p)).toThrow(/expected 'hourly'/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rejects hardcoded ARG defaults in rootfs.Dockerfile', () => {
    const dir = guestCopy('inv-drift-')
    try {
      edit(dir, 'guest-agent/rootfs.Dockerfile', (s) =>
        s.replace('ARG BUN_VERSION', 'ARG BUN_VERSION=1.4.3'),
      )
      expect(() => checkConsistency(dir)).toThrow(/must not hardcode default/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
