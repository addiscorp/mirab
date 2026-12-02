// Single source of truth for what mirab's microVM guest image carries
// (guest-agent/components.json, APS 29). The Dockerfile, build-vm-guest.sh,
// build-vm-image.ts, package.sh, workflows and check-updates.ts all read from
// here so versions and digests cannot drift.
//
//   bun scripts/guest-components.ts --shell        shell-safe vars for build-vm-guest.sh
//   bun scripts/guest-components.ts --docker-args  one KEY=VALUE per line for docker build
//   bun scripts/guest-components.ts --bun-version  pinned Bun version
//   bun scripts/guest-components.ts --check        validate inventory, Cargo.toml and Dockerfile
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'

const ROOT = resolve(import.meta.dir, '..')
export const DEFAULT_INVENTORY_PATH = join(ROOT, 'guest-agent/components.json')

const hex64 = z.string().regex(/^[0-9a-f]{64}$/, 'expected 64-char sha256 hex')
const debianPkg = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+.-]+$/, 'expected valid apt package name')

/** Plain final release version formats (rejects pre-releases such as -rc, -beta, canary). */
export const PLAIN_SEMVER_RE = /^\d+\.\d+\.\d+$/
export const PEP440_FINAL_RE = /^\d+(?:\.\d+)+$/
export const BASE_OS_VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/

export const componentKindSchema = z.enum([
  'base-os',
  'kernel',
  'guest-agent',
  'runtime',
  'program',
])
export type ComponentKind = z.infer<typeof componentKindSchema>

export const updateLaneSchema = z.enum(['hourly', 'daily'])
export type UpdateLane = z.infer<typeof updateLaneSchema>

/** High-priority components checked hourly (APS 29 §4). */
export const HOURLY_COMPONENT_IDS = new Set([
  'bun',
  'claude',
  'codex',
  'agy',
  'kimi',
])

export const upstreamSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('oci-image'),
    registry: z.string().url(),
    tokenUrl: z.string().url().optional(),
    repository: z.string().regex(/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*$/),
    tag: z.string().min(1),
  }),
  z.object({
    type: z.literal('kernel-org'),
    url: z.string().url(),
    series: z.string().regex(/^\d+\.\d+$/),
    checksumUrl: z.string().url(),
    assetTemplate: z.string().min(1),
  }),
  z.object({
    type: z.literal('github-release'),
    repo: z.string().regex(/^[^/]+\/[^/]+$/),
    tagPrefix: z.string().optional(),
    assets: z.record(z.string(), z.string()),
    checksumAsset: z.string().optional(),
  }),
  z.object({
    type: z.literal('nodejs-dist'),
    url: z.string().url(),
    major: z.number().int().positive(),
    checksumUrlTemplate: z.string().url(),
    assets: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal('claude-manifest'),
    baseUrl: z.string().url(),
    channel: z.enum(['stable', 'latest']),
    platforms: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal('npm'),
    package: z.string().min(1),
    registryUrl: z.string().url().optional(),
  }),
  z.object({
    type: z.literal('pypi'),
    package: z.string().min(1),
    baseUrl: z.string().url().optional(),
    packagetype: z.string().optional(),
  }),
  z.object({
    type: z.literal('local'),
    manifest: z.string().min(1),
  }),
])
export type UpstreamSource = z.infer<typeof upstreamSchema>

export const sha256MapSchema = z.record(z.string(), hex64)

export const guestComponentSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1),
    kind: componentKindSchema,
    version: z.string().min(1),
    release: z.string().optional(),
    image: z.string().min(1).optional(),
    packages: z.array(debianPkg).optional(),
    sha256: sha256MapSchema.optional(),
    license: z.string().min(1),
    licenseNote: z.string().optional(),
    releaseUrl: z.string().url().nullable(),
    repositoryUrl: z.string().url().nullable(),
    lane: updateLaneSchema,
    upstream: upstreamSchema,
  })
  .superRefine((c, ctx) => {
    const pattern =
      c.kind === 'base-os'
        ? BASE_OS_VERSION_RE
        : c.upstream.type === 'pypi'
          ? PEP440_FINAL_RE
          : PLAIN_SEMVER_RE
    if (!pattern.test(c.version)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['version'],
        message: `component '${c.id}' version '${c.version}' must be a plain release version matching ${pattern}`,
      })
    }
  })
export type GuestComponent = z.infer<typeof guestComponentSchema>

export const guestComponentsSchema = z.object({
  schemaVersion: z.literal(1),
  components: z.array(guestComponentSchema).min(1),
})
export type GuestComponents = z.infer<typeof guestComponentsSchema>

export function loadGuestComponents(
  path = DEFAULT_INVENTORY_PATH,
): GuestComponents {
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  const parsed = guestComponentsSchema.parse(raw)
  const ids = new Set<string>()
  for (const c of parsed.components) {
    if (ids.has(c.id)) throw new Error(`duplicate component id: ${c.id}`)
    ids.add(c.id)
    const expectedLane: UpdateLane = HOURLY_COMPONENT_IDS.has(c.id)
      ? 'hourly'
      : 'daily'
    if (c.lane !== expectedLane) {
      throw new Error(
        `component ${c.id} has lane '${c.lane}', expected '${expectedLane}'`,
      )
    }
    // The updater writes one digest per upstream asset (check-updates.ts), so a
    // release component's pinned digests are exactly its assets: an asset can't
    // be added or dropped without its digest, and every asset moves with the
    // component's one version (codex + codex-code-mode-host).
    if (c.upstream.type === 'github-release') {
      const assetKeys = Object.keys(c.upstream.assets).sort()
      const shaKeys = Object.keys(c.sha256 ?? {}).sort()
      if (assetKeys.join(',') !== shaKeys.join(',')) {
        throw new Error(
          `component ${c.id} has sha256 keys [${shaKeys.join(', ')}] but upstream assets [${assetKeys.join(', ')}]; they must match`,
        )
      }
    }
  }
  return parsed
}

export function getComponent(
  inventory: GuestComponents,
  id: string,
): GuestComponent {
  const found = inventory.components.find((c) => c.id === id)
  if (!found) throw new Error(`missing component '${id}' in inventory`)
  return found
}

function requireSha(c: GuestComponent, arch: string): string {
  const v = c.sha256?.[arch]
  if (!v) throw new Error(`component '${c.id}' is missing sha256.${arch}`)
  return v
}

export function kernelSpec(inventory: GuestComponents): {
  version: string
  sha256: string
} {
  const k = getComponent(inventory, 'linux')
  return { version: k.version, sha256: requireSha(k, 'source') }
}

export type HostPackagePlatform = 'linux-x64' | 'darwin-x64' | 'darwin-arm64'

const BUN_PLATFORM_KEYS: Record<HostPackagePlatform, string> = {
  'linux-x64': 'x64',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
}

/** Pinned Bun release archive for scripts/package.sh (single source with the guest image). */
export function bunPackageSpec(
  inventory: GuestComponents,
  platform: HostPackagePlatform,
): { version: string; zipName: string; sha256: string } {
  const bun = getComponent(inventory, 'bun')
  const key = BUN_PLATFORM_KEYS[platform]
  const sha256 = requireSha(bun, key)
  if (bun.upstream.type !== 'github-release') {
    throw new Error("component 'bun' must use github-release upstream")
  }
  const asset = bun.upstream.assets[key]
  if (!asset || !asset.endsWith('.zip')) {
    throw new Error(
      `component 'bun' is missing .zip upstream asset for '${key}'`,
    )
  }
  return {
    version: bun.version,
    zipName: asset.slice(0, -'.zip'.length),
    sha256,
  }
}

/** Build args for guest-agent/rootfs.Dockerfile, derived directly from components.json. */
export function dockerBuildArgs(
  inventory: GuestComponents,
): Record<string, string> {
  const base = getComponent(inventory, 'ubuntu')
  if (!base.image) throw new Error("component 'ubuntu' is missing image")
  if (!base.packages?.length)
    throw new Error("component 'ubuntu' is missing packages")
  const baseIndex = requireSha(base, 'index')
  requireSha(base, 'x64')
  requireSha(base, 'arm64')
  const baseImage = base.image.includes('@sha256:')
    ? base.image
    : `${base.image}@sha256:${baseIndex}`
  const bun = getComponent(inventory, 'bun')
  const node = getComponent(inventory, 'node')
  const claude = getComponent(inventory, 'claude')
  const codex = getComponent(inventory, 'codex')
  return {
    BASE_IMAGE: baseImage,
    BASE_PACKAGES: base.packages.join(' '),
    BUN_VERSION: bun.version,
    BUN_SHA256_X64: requireSha(bun, 'x64'),
    BUN_SHA256_ARM64: requireSha(bun, 'arm64'),
    NODE_VERSION: node.version,
    NODE_SHA256_X64: requireSha(node, 'x64'),
    NODE_SHA256_ARM64: requireSha(node, 'arm64'),
    CLAUDE_CODE_VERSION: claude.version,
    CLAUDE_SHA256_X64: requireSha(claude, 'x64'),
    CLAUDE_SHA256_ARM64: requireSha(claude, 'arm64'),
    CODEX_VERSION: codex.version,
    CODEX_SHA256_X64: requireSha(codex, 'x64'),
    CODEX_SHA256_ARM64: requireSha(codex, 'arm64'),
    // Codex runs every tool call through codex-code-mode-host, a second
    // binary from the same release: same version, its own digests.
    CODEX_CODE_MODE_HOST_SHA256_X64: requireSha(codex, 'code-mode-host-x64'),
    CODEX_CODE_MODE_HOST_SHA256_ARM64: requireSha(
      codex,
      'code-mode-host-arm64',
    ),
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Validate that components.json agrees with guest-agent/Cargo.toml and rootfs.Dockerfile. */
export function checkConsistency(root = ROOT): void {
  const inventory = loadGuestComponents(
    join(root, 'guest-agent/components.json'),
  )
  const args = dockerBuildArgs(inventory)
  kernelSpec(inventory)
  for (const platform of ['linux-x64', 'darwin-x64', 'darwin-arm64'] as const) {
    bunPackageSpec(inventory, platform)
  }

  // Guest agent version must match guest-agent/Cargo.toml.
  const cargo = readFileSync(join(root, 'guest-agent/Cargo.toml'), 'utf8')
  const cargoVersion = /^version = "(.+)"$/m.exec(cargo)?.[1]
  if (!cargoVersion)
    throw new Error('could not read version from guest-agent/Cargo.toml')
  const agent = getComponent(inventory, 'mirab-guest-agent')
  if (agent.version !== cargoVersion) {
    throw new Error(
      `guest-agent/components.json mirab-guest-agent version (${agent.version}) != guest-agent/Cargo.toml (${cargoVersion})`,
    )
  }

  // Every ARG in guest-agent/rootfs.Dockerfile must be supplied without a hardcoded default.
  const dockerfile = readFileSync(
    join(root, 'guest-agent/rootfs.Dockerfile'),
    'utf8',
  )
  const declared = new Set<string>()
  for (const line of dockerfile.split('\n')) {
    const m = /^ARG\s+([A-Z0-9_]+)(?:=(.*))?$/.exec(line.trim())
    if (!m) continue
    if (m[2] !== undefined) {
      throw new Error(
        `guest-agent/rootfs.Dockerfile must not hardcode default for ARG ${m[1]}; values come from guest-agent/components.json`,
      )
    }
    declared.add(m[1]!)
  }
  const supplied = new Set(Object.keys(args))
  for (const k of declared) {
    if (!supplied.has(k))
      throw new Error(
        `Dockerfile declares ARG ${k} not supplied by components.json`,
      )
  }
  for (const k of supplied) {
    if (!declared.has(k))
      throw new Error(
        `components.json supplies ARG ${k} not declared in Dockerfile`,
      )
  }
}

if (import.meta.main) {
  const flag = process.argv[2]
  try {
    if (flag === '--check') {
      checkConsistency()
      console.log('guest-agent/components.json: ok')
    } else if (flag === '--shell') {
      const inv = loadGuestComponents()
      const k = kernelSpec(inv)
      console.log(`kernel=${shQuote(k.version)}`)
      console.log(`kernel_sha256=${shQuote(k.sha256)}`)
    } else if (flag === '--docker-args') {
      const inv = loadGuestComponents()
      for (const [k, v] of Object.entries(dockerBuildArgs(inv))) {
        console.log(`${k}=${v}`)
      }
    } else if (flag === '--bun-version') {
      const inv = loadGuestComponents()
      console.log(getComponent(inv, 'bun').version)
    } else {
      throw new Error(
        'usage: guest-components.ts --shell | --docker-args | --bun-version | --check',
      )
    }
  } catch (e) {
    console.error(`guest-components: ${(e as Error).message}`)
    process.exit(1)
  }
}
