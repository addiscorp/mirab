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
  PLAIN_SEMVER_RE,
} from './guest-components'

const ROOT = join(import.meta.dir, '..')
const tmpRoot = join(ROOT, '.tmp')
const HEX64 = /^[0-9a-f]{64}$/

describe('guest-agent/components.json inventory', () => {
  test('validates cleanly, pins digests, and supplies build args without hardcoding today’s versions', () => {
    expect(() => checkConsistency(ROOT)).not.toThrow()
    const inv = loadGuestComponents()
    const args = dockerBuildArgs(inv)
    const ubuntu = getComponent(inv, 'ubuntu')
    const bun = getComponent(inv, 'bun')
    const node = getComponent(inv, 'node')
    const claude = getComponent(inv, 'claude')
    const codex = getComponent(inv, 'codex')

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
    expect(args.CLAUDE_CODE_VERSION).toBe(claude.version)
    expect(args.CLAUDE_CODE_VERSION).toMatch(PLAIN_SEMVER_RE)
    expect(claude.upstream.type).toBe('claude-manifest')
    if (claude.upstream.type === 'claude-manifest') {
      expect(claude.upstream.channel).toBe('stable')
    }
    expect(args.CODEX_VERSION).toBe(codex.version)
    expect(args.CODEX_VERSION).toMatch(PLAIN_SEMVER_RE)
    expect(args.CODEX_SHA256_X64).toBe(codex.sha256!.x64!)
    expect(args.CODEX_SHA256_ARM64).toBe(codex.sha256!.arm64!)
    expect(args.CODEX_SHA256_X64).toMatch(HEX64)
    expect(args.CODEX_SHA256_ARM64).toMatch(HEX64)
    expect(args.CODEX_CODE_MODE_HOST_SHA256_X64).toBe(
      codex.sha256!['code-mode-host-x64']!,
    )
    expect(args.CODEX_CODE_MODE_HOST_SHA256_ARM64).toBe(
      codex.sha256!['code-mode-host-arm64']!,
    )
    expect(args.CODEX_CODE_MODE_HOST_SHA256_X64).toMatch(HEX64)
    expect(args.CODEX_CODE_MODE_HOST_SHA256_ARM64).toMatch(HEX64)
    expect(codex.lane).toBe('hourly')
    expect(codex.upstream).toMatchObject({
      type: 'github-release',
      repo: 'openai/codex',
      tagPrefix: 'rust-v',
      assets: {
        x64: 'codex-x86_64-unknown-linux-musl.tar.gz',
        arm64: 'codex-aarch64-unknown-linux-musl.tar.gz',
        'code-mode-host-x64':
          'codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz',
        'code-mode-host-arm64':
          'codex-code-mode-host-aarch64-unknown-linux-musl.tar.gz',
      },
    })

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
  })

  test('the image carries Codex: without its entry or its Dockerfile step the build is refused', () => {
    // The Dockerfile installs codex from the three args, and only from them.
    const dockerfile = readFileSync(
      join(ROOT, 'guest-agent/rootfs.Dockerfile'),
      'utf8',
    )
    for (const arg of [
      'CODEX_VERSION',
      'CODEX_SHA256_X64',
      'CODEX_SHA256_ARM64',
    ]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${arg}$`, 'm'))
    }
    expect(dockerfile).toContain('/usr/local/bin/codex')
    expect(dockerfile).toContain('rust-v${CODEX_VERSION}')

    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-no-codex-'))
    try {
      mkdirSync(join(dir, 'guest-agent'), { recursive: true })
      for (const f of ['Cargo.toml', 'rootfs.Dockerfile']) {
        cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
      }
      const inv = loadGuestComponents()
      const without = structuredClone(inv)
      without.components = without.components.filter((c) => c.id !== 'codex')
      writeFileSync(
        join(dir, 'guest-agent/components.json'),
        JSON.stringify(without, null, 2),
      )
      expect(() => dockerBuildArgs(without)).toThrow(
        /missing component 'codex'/,
      )
      expect(() => checkConsistency(dir)).toThrow(/missing component 'codex'/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the image carries codex-code-mode-host with Codex: without its digests or its Dockerfile step the build is refused', () => {
    // Codex 0.173 runs every tool call through codex-code-mode-host; the
    // Dockerfile installs it from codex's version and its own two digests.
    const dockerfile = readFileSync(
      join(ROOT, 'guest-agent/rootfs.Dockerfile'),
      'utf8',
    )
    for (const arg of [
      'CODEX_CODE_MODE_HOST_SHA256_X64',
      'CODEX_CODE_MODE_HOST_SHA256_ARM64',
    ]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${arg}$`, 'm'))
    }
    expect(dockerfile).toContain(
      'install -m 755 "/tmp/codex-code-mode-host-${triple}" /usr/local/bin/codex-code-mode-host',
    )
    expect(dockerfile).toContain(
      'rust-v${CODEX_VERSION}/codex-code-mode-host-${triple}.tar.gz',
    )

    const inv = loadGuestComponents()
    // Drop the host's digests: the build args can't be made.
    const noDigest = structuredClone(inv)
    const c1 = getComponent(noDigest, 'codex')
    delete c1.sha256!['code-mode-host-x64']
    expect(() => dockerBuildArgs(noDigest)).toThrow(
      /codex' is missing sha256\.code-mode-host-x64/,
    )

    // Drop the host from the inventory entirely (asset and digest): loading
    // still works, the build args do not.
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-no-host-'))
    try {
      mkdirSync(join(dir, 'guest-agent'), { recursive: true })
      for (const f of ['Cargo.toml', 'rootfs.Dockerfile']) {
        cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
      }
      const without = structuredClone(inv)
      const c2 = getComponent(without, 'codex')
      for (const k of ['code-mode-host-x64', 'code-mode-host-arm64']) {
        delete c2.sha256![k]
        if (c2.upstream.type === 'github-release') delete c2.upstream.assets[k]
      }
      writeFileSync(
        join(dir, 'guest-agent/components.json'),
        JSON.stringify(without, null, 2),
      )
      expect(() => checkConsistency(dir)).toThrow(
        /missing sha256\.code-mode-host-x64/,
      )

      // A digest without its asset (or the reverse) is refused at load: the
      // updater writes one digest per asset, so they can't diverge.
      const halfway = structuredClone(inv)
      const c3 = getComponent(halfway, 'codex')
      if (c3.upstream.type === 'github-release') {
        delete c3.upstream.assets['code-mode-host-arm64']
      }
      writeFileSync(
        join(dir, 'guest-agent/components.json'),
        JSON.stringify(halfway, null, 2),
      )
      expect(() =>
        loadGuestComponents(join(dir, 'guest-agent/components.json')),
      ).toThrow(/codex has sha256 keys .* but upstream assets .*must match/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('passes when a component version is bumped in components.json', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-bump-'))
    try {
      mkdirSync(join(dir, 'guest-agent'), { recursive: true })
      for (const f of ['Cargo.toml', 'rootfs.Dockerfile']) {
        cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
      }
      const inv = loadGuestComponents()
      const bumped = structuredClone(inv)
      bumped.components.find((c) => c.id === 'claude')!.version = '9.9.9'
      writeFileSync(
        join(dir, 'guest-agent/components.json'),
        JSON.stringify(bumped, null, 2),
      )
      expect(() => checkConsistency(dir)).not.toThrow()
      const args = dockerBuildArgs(
        loadGuestComponents(join(dir, 'guest-agent/components.json')),
      )
      expect(args.CLAUDE_CODE_VERSION).toBe('9.9.9')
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
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-drift-'))
    try {
      mkdirSync(join(dir, 'guest-agent'), { recursive: true })
      for (const f of ['components.json', 'Cargo.toml', 'rootfs.Dockerfile']) {
        cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
      }
      const dfPath = join(dir, 'guest-agent/rootfs.Dockerfile')
      const df = readFileSync(dfPath, 'utf8').replace(
        'ARG BUN_VERSION',
        'ARG BUN_VERSION=1.4.3',
      )
      writeFileSync(dfPath, df)
      expect(() => checkConsistency(dir)).toThrow(/must not hardcode default/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
