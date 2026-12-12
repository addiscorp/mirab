// Single source of truth for what mirab's microVM guest image carries
// (guest-agent/components.json, APS 29). The Dockerfile, build-vm-guest.sh,
// build-vm-image.ts, package.sh, workflows and check-updates.ts all read from
// here so versions and digests cannot drift.
//
//   bun scripts/guest-components.ts --shell        shell-safe vars for build-vm-guest.sh
//   bun scripts/guest-components.ts --docker-args rootfs|layers
//                                                  one KEY=VALUE per line for that Dockerfile's build
//   bun scripts/guest-components.ts --layers       `<name>\t<version>\t<requires, comma separated>`
//                                                  per tool layer, in build order
//   bun scripts/guest-components.ts --bun-version  pinned Bun version
//   bun scripts/guest-components.ts --tools        `<id>\t<dir>\t<version>` per agent CLI
//   bun scripts/guest-components.ts --check-installed x64|arm64 <listing.json>
//                                                  an image installed exactly its lockfiles' packages
//   bun scripts/guest-components.ts --check        validate inventory, Cargo.toml, Dockerfile
//                                                  and each tool's package.json + bun.lock
//   bun scripts/guest-components.ts --publish <out> --dpkg x64=<tsv> --dpkg arm64=<tsv>
//                                                  the release's inventory: this one plus
//                                                  each image's Ubuntu packages (dpkg)
//
// The agent CLIs (claude, codex) install with their makers' own npm packages
// from guest-agent/tools/<id>/{package.json,bun.lock}; their entries list the
// lockfile's packages and integrity instead of digests of our own.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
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
    type: z.literal('npm'),
    package: z.string().min(1),
    /** The dist-tag that names the release to follow (default `latest`). */
    distTag: z.string().min(1).optional(),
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

/** One package a tool's lockfile installs (or may, on another platform). */
export const lockedPackageSchema = z.object({
  /** Where it installs: node_modules/<name> (an alias for platform packages). */
  name: z.string().min(1),
  /** What the registry calls it, and its exact version. */
  package: z.string().min(1),
  version: z.string().min(1),
  /** The registry's sha512 of the tarball, as the lockfile pins it. */
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+=*$/, 'expected sha512'),
  /** Platform filters: only a matching machine installs it. */
  os: z.string().optional(),
  cpu: z.string().optional(),
  libc: z.string().optional(),
  /** It declares install scripts; they run only if trusted (`trustedDependencies`). */
  hasInstallScript: z.boolean().optional(),
})
export type LockedPackage = z.infer<typeof lockedPackageSchema>

/** An agent CLI installed from its makers' own npm package at image build:
 *  `<dir>/package.json` + `<dir>/bun.lock` → `<prefix>`, with `<bin>` on PATH. */
export const toolInstallSchema = z.object({
  manager: z.literal('bun'),
  dir: z.string().regex(/^guest-agent\/tools\/[a-z0-9][a-z0-9-]*$/),
  prefix: z.string().regex(/^\/opt\/tools\/[a-z0-9][a-z0-9-]*$/),
  bin: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** How `/usr/local/bin/<bin>` starts it: `link` to the package's bin (a
   *  native binary), or `bun` running the package's JS launcher with the
   *  image's Bun (APS 29 §3: Bun, not Node). */
  entry: z.enum(['link', 'bun']),
  /** Packages whose install scripts run (the tool's trustedDependencies). */
  trustedDependencies: z.array(z.string().min(1)),
  /** Every package in the lockfile, the tool's own first. */
  packages: z.array(lockedPackageSchema).min(1),
})
export type ToolInstall = z.infer<typeof toolInstallSchema>

/** What one guest image architecture has installed from Ubuntu (dpkg),
 *  written into the published inventory at release, never into the repo's. */
export const installedPackagesSchema = z.record(
  z.string(),
  z.array(z.object({ package: z.string().min(1), version: z.string().min(1) })),
)

export const guestComponentSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    name: z.string().min(1),
    kind: componentKindSchema,
    version: z.string().min(1),
    release: z.string().optional(),
    image: z.string().min(1).optional(),
    packages: z.array(debianPkg).optional(),
    installed: installedPackagesSchema.optional(),
    sha256: sha256MapSchema.optional(),
    install: toolInstallSchema.optional(),
    /** It is a layer of mirab-guest, not part of the base (APS 29 §1): its own
     *  read-only image, named by its id and mounted at /opt/tools/<id>.
     *  `requires`: the layers it needs beside it (codex's launcher runs on bun). */
    layer: z
      .object({ requires: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)) })
      .optional(),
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
    if (c.install) checkToolEntry(c, c.install)
    if (c.layer && c.kind !== 'runtime' && c.kind !== 'program') {
      throw new Error(
        `component ${c.id}: only a runtime or a program is a layer`,
      )
    }
    if (c.installed && c.kind !== 'base-os') {
      throw new Error(
        `component ${c.id}: only the base OS lists installed packages`,
      )
    }
  }
  checkLayers(parsed)
  return parsed
}

/** A layer of mirab-guest: `name`.sqfs, mounted at /opt/tools/<name>. */
export interface LayerSpec {
  name: string
  version: string
  /** The layers it needs beside it, by name. */
  requires: string[]
}

/** Names a layer can't take: a manifest's file roles (a download's progress
 *  names a file by its role, or its layer). */
const RESERVED_LAYER_NAMES = ['kernel', 'rootfs', 'vz', 'agent']

/** Every layer, in build order (inventory order: Bun first, as the tools
 *  install with it). */
export function layerSpecs(inventory: GuestComponents): LayerSpec[] {
  return inventory.components.flatMap((c) =>
    c.layer
      ? [{ name: c.id, version: c.version, requires: c.layer.requires }]
      : [],
  )
}

/** Bun and every lockfile tool is a layer (the base holds neither); a layer
 *  requires only layers, and a tool whose launcher runs on Bun requires it. */
function checkLayers(inventory: GuestComponents): void {
  const layers = layerSpecs(inventory)
  const names = new Set(layers.map((l) => l.name))
  for (const c of inventory.components) {
    if ((c.id === 'bun' || c.id === 'workerd' || c.install) && !c.layer) {
      throw new Error(
        `component ${c.id} must be a layer ("layer": {"requires": [...]}): the base holds no Bun, workerd or agent CLI`,
      )
    }
    if (!c.layer) continue
    if (RESERVED_LAYER_NAMES.includes(c.id)) {
      throw new Error(`component ${c.id}: a layer can't be named ${c.id}`)
    }
    for (const r of c.layer.requires) {
      if (r === c.id || !names.has(r)) {
        throw new Error(
          `component ${c.id} requires '${r}', which is not another layer`,
        )
      }
    }
    if (c.install?.entry === 'bun' && !c.layer.requires.includes('bun')) {
      throw new Error(
        `component ${c.id} starts with Bun (install.entry), so its layer must require 'bun'`,
      )
    }
  }
}

/** A tool installed from its lockfile: the registry package is its upstream,
 *  its integrity is the lockfile's (no sha256 of our own), and it lives at
 *  guest-agent/tools/<id> → /opt/tools/<id>. */
function checkToolEntry(c: GuestComponent, t: ToolInstall): void {
  if (c.upstream.type !== 'npm') {
    throw new Error(
      `component ${c.id} installs from a lockfile, so its upstream must be npm`,
    )
  }
  if (c.sha256) {
    throw new Error(
      `component ${c.id} installs from a lockfile: its integrity is the lockfile's, not a sha256 map`,
    )
  }
  if (t.dir !== `guest-agent/tools/${c.id}`) {
    throw new Error(
      `component ${c.id}: install.dir must be guest-agent/tools/${c.id}`,
    )
  }
  if (t.prefix !== `/opt/tools/${c.id}`) {
    throw new Error(
      `component ${c.id}: install.prefix must be /opt/tools/${c.id}`,
    )
  }
  const pkg = c.upstream.package
  const top = t.packages[0]
  if (
    !top ||
    top.name !== pkg ||
    top.package !== pkg ||
    top.version !== c.version
  ) {
    throw new Error(
      `component ${c.id} is ${pkg}@${c.version} but its locked packages start with ${top ? `${top.package}@${top.version}` : 'none'}`,
    )
  }
}

/** bun.lock is JSON with trailing commas. */
export function parseBunLock(text: string): {
  workspaces: Record<string, { dependencies?: Record<string, string> }>
  trustedDependencies?: string[]
  packages: Record<string, unknown[]>
} {
  let parsed
  try {
    parsed = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1'))
  } catch {
    // Never the parser's message: it quotes the text, which may be anything.
    throw new Error('not a bun.lock: it does not parse as JSON')
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.packages) {
    throw new Error('not a bun.lock: no packages')
  }
  return parsed
}

/** Every package a bun.lock installs, as the inventory lists them: the one
 *  function both the inventory check and the updater read a lockfile with. */
export function lockedPackages(lockText: string, top: string): LockedPackage[] {
  const lock = parseBunLock(lockText)
  const out: LockedPackage[] = []
  for (const [name, entry] of Object.entries(lock.packages)) {
    const [resolved, , meta, integrity] = entry as [
      string,
      string,
      Record<string, unknown> | undefined,
      string,
    ]
    const at = resolved.lastIndexOf('@')
    if (at <= 0) throw new Error(`bun.lock: cannot read '${resolved}'`)
    const m = meta ?? {}
    out.push(
      lockedPackageSchema.parse({
        name,
        package: resolved.slice(0, at),
        version: resolved.slice(at + 1),
        integrity,
        ...(typeof m.os === 'string' ? { os: m.os } : {}),
        ...(typeof m.cpu === 'string' ? { cpu: m.cpu } : {}),
        ...(typeof m.libc === 'string' ? { libc: m.libc } : {}),
        ...(m.hasInstallScript === true ? { hasInstallScript: true } : {}),
      }),
    )
  }
  // The tool's own package first, then the rest as the lockfile orders them.
  out.sort((a, b) => Number(b.name === top) - Number(a.name === top))
  return out
}

/** The package.json a tool installs from: its one dependency at its version. */
export function toolPackageJson(
  current: string,
  pkg: string,
  version: string,
): string {
  const json = JSON.parse(current) as Record<string, unknown>
  return (
    JSON.stringify({ ...json, dependencies: { [pkg]: version } }, null, 2) +
    '\n'
  )
}

export interface ToolSpec {
  id: string
  version: string
  install: ToolInstall
  package: string
}

/** Every component installed from a lockfile, in inventory order. */
export function toolSpecs(inventory: GuestComponents): ToolSpec[] {
  return inventory.components.flatMap((c) =>
    c.install && c.upstream.type === 'npm'
      ? [
          {
            id: c.id,
            version: c.version,
            install: c.install,
            package: c.upstream.package,
          },
        ]
      : [],
  )
}

/** The tool's files agree with its inventory entry: package.json names
 *  exactly the inventory's version and trusted packages, bun.lock resolves
 *  that, and the inventory lists every package the lockfile has. */
export function checkToolFiles(
  root: string,
  t: ToolSpec,
  registries: string[] = NPM_REGISTRIES,
): void {
  const dir = join(root, t.install.dir)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    optionalDependencies?: unknown
    devDependencies?: unknown
    trustedDependencies?: string[]
  }
  const deps = JSON.stringify(pkg.dependencies ?? {})
  if (deps !== JSON.stringify({ [t.package]: t.version })) {
    throw new Error(
      `${t.install.dir}/package.json depends on ${deps}, expected exactly {"${t.package}":"${t.version}"} (components.json)`,
    )
  }
  if (pkg.optionalDependencies || pkg.devDependencies) {
    throw new Error(
      `${t.install.dir}/package.json must name only its tool, in dependencies`,
    )
  }
  // Present, always: without the field Bun runs the install scripts of
  // packages on its own built-in allow-list (esbuild and others), transitive
  // ones too. An empty list blocks every script.
  if (!Array.isArray(pkg.trustedDependencies)) {
    throw new Error(
      `${t.install.dir}/package.json must list trustedDependencies (an empty list trusts none; an absent one trusts Bun's built-in list)`,
    )
  }
  const trusted = JSON.stringify([...pkg.trustedDependencies].sort())
  if (trusted !== JSON.stringify([...t.install.trustedDependencies].sort())) {
    throw new Error(
      `${t.install.dir}/package.json trusts ${trusted} but components.json lists ${JSON.stringify(t.install.trustedDependencies)}`,
    )
  }
  const lockText = readFileSync(join(dir, 'bun.lock'), 'utf8')
  checkToolLock(
    lockText,
    readFileSync(join(dir, 'package.json'), 'utf8'),
    t.package,
    t.install.dir,
    registries,
  )
  const listed = JSON.stringify(t.install.packages)
  const locked = JSON.stringify(lockedPackages(lockText, t.package))
  if (listed !== locked) {
    throw new Error(
      `components.json ${t.id}.install.packages differs from ${t.install.dir}/bun.lock; list exactly what the lockfile has`,
    )
  }
}

/** guest-agent/layers.Dockerfile installs each tool from its lockfile, in its
 *  own stage, puts every one in the `assembled` stage, and uses nothing else
 *  from guest-agent/tools. */
export function checkToolDockerfile(
  dockerfile: string,
  tools: ToolSpec[],
  binPaths: Record<string, string>,
  layers?: LayerSpec[],
) {
  const lines = dockerfile.split('\n')
  for (const t of tools) {
    const { prefix } = t.install
    const copy = `COPY tools/${t.id}/package.json tools/${t.id}/bun.lock ${prefix}/`
    const at = lines.findIndex((l) => l.trim() === copy)
    if (at < 0) {
      throw new Error(`guest-agent/layers.Dockerfile must ${copy}`)
    }
    if (lines[at - 1]?.trim() !== `FROM bun AS ${t.id}`) {
      throw new Error(
        `guest-agent/layers.Dockerfile: '${copy}' must open the stage 'FROM bun AS ${t.id}'`,
      )
    }
    // The RUN right after it, with its continuation lines.
    const run: string[] = []
    for (let i = at + 1; i < lines.length; i++) {
      run.push(lines[i]!.trim())
      if (!lines[i]!.trimEnd().endsWith('\\')) break
    }
    const step = run.join('\n')
    const binPath = binPaths[t.id]
    if (!binPath) throw new Error(`no bin path for ${t.id}`)
    for (const want of [
      `RUN cd ${prefix} \\`,
      toolInstallCommand(t.install.trustedDependencies),
      toolEntryCommand(t, binPath),
      `printf '${t.id}\\n' > .mirab/name`,
    ]) {
      if (!step.includes(want)) {
        throw new Error(
          `guest-agent/layers.Dockerfile: the step after '${copy}' must include '${want}'`,
        )
      }
    }
    if (
      !lines.some((l) => l.trim() === `COPY --from=${t.id} ${prefix} ${prefix}`)
    ) {
      throw new Error(
        `guest-agent/layers.Dockerfile: the assembled stage must COPY --from=${t.id} ${prefix} ${prefix}`,
      )
    }
    if (
      (t.install.trustedDependencies.length > 0 &&
        step.includes('--ignore-scripts')) ||
      step.includes('--no-save')
    ) {
      throw new Error(
        `guest-agent/layers.Dockerfile installs ${t.id} with a flag that changes what its lockfile says`,
      )
    }
  }
  const toolIds = new Set(tools.map((t) => t.id))
  for (const l of (layers ?? []).filter(
    (x) => x.name !== 'bun' && !toolIds.has(x.name),
  )) {
    const prefix = `/opt/tools/${l.name}`
    if (
      !lines.some(
        (line) => line.trim() === `FROM \${ROOTFS_IMAGE} AS ${l.name}`,
      )
    ) {
      throw new Error(
        `guest-agent/layers.Dockerfile must define stage 'FROM \${ROOTFS_IMAGE} AS ${l.name}'`,
      )
    }
    if (!dockerfile.includes(`printf '${l.name}\\n' > ${prefix}/.mirab/name`)) {
      throw new Error(
        `guest-agent/layers.Dockerfile: layer ${l.name} must write ${prefix}/.mirab/name`,
      )
    }
    if (
      !lines.some(
        (line) => line.trim() === `COPY --from=${l.name} ${prefix} ${prefix}`,
      )
    ) {
      throw new Error(
        `guest-agent/layers.Dockerfile: the assembled stage must COPY --from=${l.name} ${prefix} ${prefix}`,
      )
    }
  }
  const linked = layers
    ? layers.filter((l) => l.name !== 'bun').map((l) => l.name)
    : tools.map((t) => t.id)
  const link = `RUN /bin/sh /usr/local/lib/mirab/layers.sh link ${linked.join(' ')}`
  if (!lines.some((l) => l.trim() === link)) {
    throw new Error(
      `guest-agent/layers.Dockerfile: the assembled stage must '${link}'`,
    )
  }
  const known = new Set(tools.map((t) => t.id))
  // Build-context paths (`COPY tools/<id>/…`), not /opt/tools/<name>.
  for (const m of dockerfile.matchAll(/(?<![\w/])tools\/([a-z0-9-]+)\//g)) {
    if (!known.has(m[1]!)) {
      throw new Error(
        `guest-agent/layers.Dockerfile uses tools/${m[1]}/, which components.json does not list`,
      )
    }
  }
}

/** How the Dockerfile installs a tool: from its lockfile exactly, and, while
 *  it trusts no package, with install scripts off as well (belt and braces
 *  with `"trustedDependencies": []`). The tests install with this too. */
export function toolInstallCommand(trusted: string[]): string {
  return `bun install --frozen-lockfile --production${trusted.length === 0 ? ' --ignore-scripts' : ''}`
}

/** How a tool's layer names its command (`entry`), in `.mirab/bin`, which
 *  guest-agent/layers.sh links into /usr/local/bin when the layer mounts. */
export function toolEntryCommand(t: ToolSpec, binPath: string): string {
  const { prefix, bin, entry } = t.install
  return entry === 'link'
    ? `ln -s ../../node_modules/.bin/${bin} .mirab/bin/${bin}`
    : `printf '#!/bin/sh\\nexec /usr/local/bin/bun ${prefix}/node_modules/${t.package}/${binPath} "$@"\\n' > .mirab/bin/${bin}`
}

/** The top package's bin `name`, as its lockfile entry declares it. */
export function lockedBinPath(lockText: string, pkg: string, bin: string) {
  const entry = parseBunLock(lockText).packages[pkg]
  const meta = (entry?.[2] ?? {}) as { bin?: Record<string, string> }
  const path = meta.bin?.[bin]
  if (!path) throw new Error(`bun.lock: ${pkg} has no bin '${bin}'`)
  return path
}

/**
 * The lockfile holds exactly the tool's own package and the platform
 * packages it names as optionalDependencies (resolved as named), each with
 * os and cpu, and libc wherever one platform has more than one build (Bun
 * 1.4.0 wrote no libc, and a glibc image then installed the musl build too).
 * A release that adds any other package fails here, until a person looks.
 */
/** A tool's bun.lock is the one for its package.json: made for exactly its
 *  dependencies, every package resolved from the registry (`""`, or that
 *  registry's own tarball path; no other URL, git or file source) at a plain version with a sha512 integrity, and only
 *  the tool and its platform packages (checkLockedSet). The inventory check
 *  and the updater both check a lockfile with this. */
export const NPM_REGISTRIES = ['https://registry.npmjs.org']

export function checkToolLock(
  lockText: string,
  packageJson: string,
  pkg: string,
  where: string,
  registries: string[] = NPM_REGISTRIES,
) {
  const lock = parseBunLock(lockText)
  const pinned = (
    JSON.parse(packageJson) as { dependencies?: Record<string, string> }
  ).dependencies
  const deps = JSON.stringify(pinned ?? {})
  // Nothing in the lockfile but what Bun writes for one plain dependency: no
  // overrides, patches or catalogs, one workspace, no trusted scripts.
  const extra = Object.keys(lock).filter(
    (k) =>
      ![
        'lockfileVersion',
        'configVersion',
        'workspaces',
        'packages',
        'trustedDependencies',
      ].includes(k),
  )
  if (extra.length > 0)
    throw new Error(
      `${where}/bun.lock has ${extra.join(', ')}; a tool's lockfile holds its workspace and packages only`,
    )
  if (JSON.stringify(Object.keys(lock.workspaces ?? {})) !== '[""]')
    throw new Error(`${where}/bun.lock must have exactly one workspace ("")`)
  const ws = Object.keys(lock.workspaces['']!).filter(
    (k) => k !== 'name' && k !== 'dependencies',
  )
  if (ws.length > 0)
    throw new Error(
      `${where}/bun.lock's workspace has ${ws.join(', ')}; only name and dependencies`,
    )
  if ((lock.trustedDependencies ?? []).length > 0)
    throw new Error(
      `${where}/bun.lock trusts ${lock.trustedDependencies!.join(', ')}; no package's install scripts may run`,
    )
  const lockDeps = JSON.stringify(lock.workspaces['']?.dependencies ?? {})
  if (lockDeps !== deps) {
    throw new Error(
      `${where}/bun.lock was made for ${lockDeps}, not package.json's ${deps}: regenerate it (bun install --lockfile-only)`,
    )
  }
  for (const [name, entry] of Object.entries(lock.packages)) {
    const [resolved, registry, , integrity] = entry as unknown[]
    const at = typeof resolved === 'string' ? resolved.lastIndexOf('@') : -1
    const version = at > 0 ? (resolved as string).slice(at + 1) : ''
    const resolvedName = at > 0 ? (resolved as string).slice(0, at) : ''
    // "" is the default registry; a URL must be a registry's own tarball path.
    const tarball = `${resolvedName}/-/${resolvedName.split('/').pop()}-${version}.tgz`
    const fromRegistry =
      registry === '' ||
      registries.some((r) => registry === `${r.replace(/\/$/, '')}/${tarball}`)
    if (
      !fromRegistry ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
        version,
      ) ||
      typeof integrity !== 'string' ||
      !integrity.startsWith('sha512-')
    ) {
      throw new Error(
        `${where}/bun.lock: ${name} resolves to ${JSON.stringify(resolved)} from ${JSON.stringify(registry)}; only registry packages at a plain version with a sha512 integrity are allowed`,
      )
    }
  }
  // The tool itself resolves to exactly the version package.json pins.
  const want = `${pkg}@${pinned?.[pkg] ?? ''}`
  const top = (lock.packages[pkg] ?? [])[0]
  if (top !== want)
    throw new Error(
      `${where}/bun.lock resolves ${pkg} to ${JSON.stringify(top)}, not ${want}`,
    )
  checkLockedSet(lockText, pkg, where)
}

export function checkLockedSet(lockText: string, pkg: string, where: string) {
  const lock = parseBunLock(lockText)
  const top = lock.packages[pkg]
  if (!top) throw new Error(`${where}/bun.lock has no ${pkg}`)
  const meta = (top[2] ?? {}) as {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
  }
  if (
    Object.keys(meta.dependencies ?? {}).length > 0 ||
    Object.keys(meta.peerDependencies ?? {}).length > 0
  ) {
    throw new Error(
      `${where}/bun.lock: ${pkg} now has dependencies (${Object.keys({ ...meta.dependencies, ...meta.peerDependencies }).join(', ')}); only its own platform packages are expected`,
    )
  }
  const optional = meta.optionalDependencies ?? {}
  const want = [pkg, ...Object.keys(optional)].sort()
  const have = Object.keys(lock.packages).sort()
  if (JSON.stringify(want) !== JSON.stringify(have)) {
    const extra = have.filter((n) => !want.includes(n))
    const missing = want.filter((n) => !have.includes(n))
    throw new Error(
      `${where}/bun.lock must hold ${pkg} and its platform packages only` +
        (extra.length ? `; extra: ${extra.join(', ')}` : '') +
        (missing.length ? `; missing: ${missing.join(', ')}` : ''),
    )
  }
  const packages = lockedPackages(lockText, pkg)
  for (const p of packages.slice(1)) {
    const spec = optional[p.name]!
    const named = spec.startsWith('npm:') ? spec.slice(4) : `${p.name}@${spec}`
    if (named !== `${p.package}@${p.version}`) {
      throw new Error(
        `${where}/bun.lock resolves ${p.name} to ${p.package}@${p.version}, but ${pkg} names ${named}`,
      )
    }
    if (!p.os || !p.cpu) {
      throw new Error(`${where}/bun.lock: ${p.name} has no os/cpu`)
    }
  }
  for (const p of packages.slice(1)) {
    if (p.os !== 'linux') continue
    const builds = packages.filter((q) => q.os === 'linux' && q.cpu === p.cpu)
    if (builds.length > 1 && !p.libc) {
      throw new Error(
        `${where}/bun.lock: ${p.name} has no libc, but linux-${p.cpu} has ${builds.length} builds; regenerate it with the pinned Bun`,
      )
    }
  }
}

/** The packages Bun must install from `packages` on this image: the tool's
 *  own and the one build for linux/<arch>/glibc. */
export function expectedInstalled(
  packages: LockedPackage[],
  arch: 'x64' | 'arm64',
): LockedPackage[] {
  return packages.filter(
    (p, i) =>
      i === 0 ||
      ((!p.os || p.os === 'linux') &&
        (!p.cpu || p.cpu === arch) &&
        (!p.libc || p.libc === 'glibc')),
  )
}

/** What an image has under /opt/tools/<id>/node_modules: install name,
 *  and the name and version its package.json says. */
export type InstalledListing = Record<
  string,
  { name: string; package: string; version: string }[]
>

/** The image installed exactly the lockfile's packages for its platform:
 *  nothing missing (a platform package that 404'd is only a Bun warning),
 *  nothing extra (a musl build), each at its locked version. */
export function checkInstalled(
  tools: ToolSpec[],
  arch: 'x64' | 'arm64',
  listing: InstalledListing,
): void {
  for (const t of tools) {
    const want = expectedInstalled(t.install.packages, arch)
      .map((p) => `${p.name} ${p.package}@${p.version}`)
      .sort()
    if (want.length < 2) {
      throw new Error(`${t.id} locks no linux-${arch} glibc build`)
    }
    const have = (listing[t.id] ?? [])
      .map((p) => `${p.name} ${p.package}@${p.version}`)
      .sort()
    if (JSON.stringify(want) !== JSON.stringify(have)) {
      throw new Error(
        `${t.install.prefix}: installed [${have.join(', ')}], but its lockfile says [${want.join(', ')}] for linux-${arch}`,
      )
    }
  }
}

/** One dpkg-query line per package: `<package>\t<version>`. */
export function parseDpkgList(
  text: string,
): { package: string; version: string }[] {
  const out: { package: string; version: string }[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const [pkg, version, ...rest] = line.split('\t')
    if (!pkg || !version || rest.length > 0) {
      throw new Error(`dpkg list: cannot read '${line}'`)
    }
    out.push({ package: pkg, version })
  }
  if (out.length === 0) throw new Error('dpkg list is empty')
  return out.sort((a, b) => a.package.localeCompare(b.package))
}

/** The inventory a release publishes: the repo's, with every Ubuntu package
 *  each architecture's image has installed (scripts/build-vm-guest.sh's
 *  dpkg.tsv). */
export function publishedInventory(
  inventory: GuestComponents,
  dpkg: Record<string, string>,
): GuestComponents {
  const installed = Object.fromEntries(
    Object.entries(dpkg)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([arch, text]) => [arch, parseDpkgList(text)]),
  )
  return guestComponentsSchema.parse({
    ...inventory,
    components: inventory.components.map((c) =>
      c.kind === 'base-os' ? { ...c, installed } : c,
    ),
  })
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

/** Build args for guest-agent/rootfs.Dockerfile (the base) and
 *  guest-agent/layers.Dockerfile (Bun and the agent CLIs), derived directly
 *  from components.json. ROOTFS_IMAGE, the base the layers build on, is the
 *  build's own (scripts/build-vm-guest.sh). */
export function dockerBuildArgs(inventory: GuestComponents): {
  rootfs: Record<string, string>
  layers: Record<string, string>
} {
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
  const workerd = getComponent(inventory, 'workerd')
  // The agent CLIs install from their lockfiles (toolSpecs), not build args;
  // the image must still carry both.
  for (const id of ['claude', 'codex']) {
    if (!getComponent(inventory, id).install) {
      throw new Error(`component '${id}' must install from a lockfile`)
    }
  }
  return {
    rootfs: {
      BASE_IMAGE: baseImage,
      BASE_PACKAGES: base.packages.join(' '),
      NODE_VERSION: node.version,
      NODE_SHA256_X64: requireSha(node, 'x64'),
      NODE_SHA256_ARM64: requireSha(node, 'arm64'),
    },
    layers: {
      BUN_VERSION: bun.version,
      BUN_SHA256_X64: requireSha(bun, 'x64'),
      BUN_SHA256_ARM64: requireSha(bun, 'arm64'),
      WORKERD_VERSION: workerd.version,
      WORKERD_SHA256_X64: requireSha(workerd, 'x64'),
      WORKERD_SHA256_ARM64: requireSha(workerd, 'arm64'),
    },
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/** Validate that components.json agrees with guest-agent/Cargo.toml and rootfs.Dockerfile. */
/** `registries`: where a lockfile may resolve from (tests add their stand-in). */
export function checkConsistency(
  root = ROOT,
  registries: string[] = NPM_REGISTRIES,
): void {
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

  // Every ARG in each Dockerfile must be supplied without a hardcoded default.
  const read = (name: string) =>
    readFileSync(join(root, 'guest-agent', name), 'utf8')
  const checkArgs = (
    name: string,
    supplied: Set<string>,
    own: string[] = [],
  ) => {
    const declared = new Set<string>()
    for (const line of read(name).split('\n')) {
      const m = /^ARG\s+([A-Z0-9_]+)(?:=(.*))?$/.exec(line.trim())
      if (!m) continue
      if (m[2] !== undefined) {
        throw new Error(
          `guest-agent/${name} must not hardcode default for ARG ${m[1]}; values come from guest-agent/components.json`,
        )
      }
      declared.add(m[1]!)
    }
    for (const k of declared) {
      if (!supplied.has(k) && !own.includes(k))
        throw new Error(
          `guest-agent/${name} declares ARG ${k} not supplied by components.json`,
        )
    }
    for (const k of [...supplied, ...own]) {
      if (!declared.has(k))
        throw new Error(
          `components.json supplies ARG ${k} not declared in guest-agent/${name}`,
        )
    }
  }
  checkArgs('rootfs.Dockerfile', new Set(Object.keys(args.rootfs)))
  checkArgs('layers.Dockerfile', new Set(Object.keys(args.layers)), [
    'ROOTFS_IMAGE',
  ])
  // The base holds no layer's files: Bun, workerd and the tools are layers.Dockerfile's.
  if (
    /tools\/|\bbun\b|\bworkerd\b/i.test(
      read('rootfs.Dockerfile').replace(/^#.*$/gm, ''),
    )
  ) {
    throw new Error(
      'guest-agent/rootfs.Dockerfile is the base: Bun and the agent CLIs are layers (guest-agent/layers.Dockerfile)',
    )
  }
  const dockerfile = read('layers.Dockerfile')

  // The agent CLIs: lockfiles agree with the inventory, and the Dockerfile
  // installs from them. Every guest-agent/tools/<name> is an inventory tool.
  const tools = toolSpecs(inventory)
  for (const t of tools) checkToolFiles(root, t, registries)
  checkToolDockerfile(
    dockerfile,
    tools,
    Object.fromEntries(
      tools.map((t) => [
        t.id,
        lockedBinPath(
          readFileSync(join(root, t.install.dir, 'bun.lock'), 'utf8'),
          t.package,
          t.install.bin,
        ),
      ]),
    ),
    layerSpecs(inventory),
  )
  const toolsDir = join(root, 'guest-agent/tools')
  if (existsSync(toolsDir)) {
    for (const name of readdirSync(toolsDir)) {
      if (!tools.some((t) => t.id === name)) {
        throw new Error(
          `guest-agent/tools/${name} is not a component in guest-agent/components.json`,
        )
      }
    }
  }
  for (const c of inventory.components) {
    if (c.installed) {
      throw new Error(
        `guest-agent/components.json: ${c.id}.installed is written at release (--publish), not kept in the repo`,
      )
    }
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
      const which = process.argv[3]
      if (which !== 'rootfs' && which !== 'layers') {
        throw new Error('--docker-args rootfs|layers')
      }
      for (const [k, v] of Object.entries(dockerBuildArgs(inv)[which])) {
        console.log(`${k}=${v}`)
      }
    } else if (flag === '--layers') {
      for (const l of layerSpecs(loadGuestComponents())) {
        console.log(`${l.name}\t${l.version}\t${l.requires.join(',')}`)
      }
    } else if (flag === '--bun-version') {
      const inv = loadGuestComponents()
      console.log(getComponent(inv, 'bun').version)
    } else if (flag === '--tools') {
      for (const t of toolSpecs(loadGuestComponents())) {
        console.log(`${t.id}\t${t.install.dir}\t${t.version}`)
      }
    } else if (flag === '--check-installed') {
      const arch = process.argv[3]
      const file = process.argv[4]
      if ((arch !== 'x64' && arch !== 'arm64') || !file) {
        throw new Error('--check-installed x64|arm64 <listing.json>')
      }
      checkInstalled(
        toolSpecs(loadGuestComponents()),
        arch,
        JSON.parse(readFileSync(file, 'utf8')) as InstalledListing,
      )
      console.log(
        `agent CLIs: the installed packages are the lockfiles' for linux-${arch}`,
      )
    } else if (flag === '--publish') {
      const out = process.argv[3]
      if (!out) throw new Error('--publish <out> --dpkg <arch>=<file>...')
      const dpkg: Record<string, string> = {}
      for (let i = 4; i < process.argv.length; i += 2) {
        const [arch, file] = (process.argv[i + 1] ?? '').split('=')
        if (process.argv[i] !== '--dpkg' || !arch || !file) {
          throw new Error(`--publish: expected --dpkg <arch>=<file>`)
        }
        dpkg[arch] = readFileSync(file, 'utf8')
      }
      for (const arch of ['x64', 'arm64']) {
        if (!dpkg[arch]) throw new Error(`--publish: no --dpkg ${arch}=<file>`)
      }
      checkConsistency()
      const published = publishedInventory(loadGuestComponents(), dpkg)
      writeFileSync(out, JSON.stringify(published, null, 2) + '\n')
    } else {
      throw new Error(
        'usage: guest-components.ts --shell | --docker-args rootfs|layers | --layers | --bun-version | --tools | --check | --check-installed x64|arm64 <listing.json> | --publish <out> --dpkg x64=<file> --dpkg arm64=<file>',
      )
    }
  } catch (e) {
    console.error(`guest-components: ${(e as Error).message}`)
    process.exit(1)
  }
}
