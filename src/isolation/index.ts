import { z } from 'zod'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  defaultFirecracker,
  firecrackerAvailable,
  firecrackerHostReady,
  startFirecracker,
  type FirecrackerConfig,
  type VmStartOptions,
} from './firecracker'
import { networkState, networkStatusLine } from './network'
import {
  startVz,
  vzAvailable,
  vzHostReady,
  vzNetworkState,
  vzNetworkStatusLine,
} from './vz'
import { ociAvailable, startOci, type OciConfig } from './container'
import {
  colimaMountFor,
  colimaStatusLine,
  detectColima,
  systemColimaProbe,
  type ColimaState,
} from './colima'
import {
  hostUserState,
  startHostUser,
  systemProbe,
  type HostUserState,
} from './host-user'
import {
  IsolationRefused,
  LEVELS,
  labelFor,
  resolveIsolation,
  type Level,
  type Resolved,
} from './policy'
import {
  defaultVz,
  ensureVmImage,
  installedVmPath,
  layersOfRootfs,
  localImageInstalled,
  storePath,
  managedVmPath,
  releaseImageInstalled,
  vmImagePaths,
  vmPlatform,
  VmImageError,
  VmImageIncompatible,
  type VmImageProgress,
  type VmPlatform,
} from './image'
import type { Isolation } from './session'
import type { GuestPublicKeys } from './guest-image'

export * from './policy'
export type { Isolation } from './session'
export { vmImagePaths } from './image'
export type { VmImageProgress, VmPlatform } from './image'

const level = z.enum(LEVELS)

/** `<config dir>/isolation.json`: what the owner set once on this host. */
export const hostConfigSchema = (configDir: string) => {
  // The installed image as it is now, read once: one record names the
  // kernel, the rootfs and the layers, so they are one version's.
  const image = vmImagePaths(configDir)
  return z.strictObject({
    floor: level.optional(),
    default: level.optional(),
    vm: z
      .strictObject({
        /** Linux: the bundled one next to mirab, else `firecracker` on PATH. */
        firecracker: z.string().default(() => defaultFirecracker()),
        /** macOS: the signed Virtualization.framework helper: the one
         *  shipped with mirab (libexec/mirab-vz), else the published one in
         *  <config dir>/vm when it was fetched, else `mirab-vz` on PATH
         *  (scripts/build-vz-helper.sh). */
        vz: z.string().default(() => defaultVz(configDir)),
        kernel: z.string().default(image.kernel),
        rootfs: z.string().default(image.rootfs),
        /** Tool layers: read-only images, each attached as its own disk and
         *  mounted at /opt/tools/<name> by the guest's init. Default: the
         *  installed image's, with its kernel and rootfs; none with a kernel
         *  or rootfs of the owner's own. */
        layers: z
          .array(z.strictObject({ name: z.string(), path: z.string() }))
          .optional(),
        memoryMiB: z.number().int().min(128).default(1024),
        vcpus: z.number().int().min(1).default(2),
        egress: z.enum(['auto', 'block', 'allow']).default('auto'),
        /** macOS guests (Apple silicon): a provisioned base directory;
         *  by default the newest one `mirab image pull macos` made. */
        macos: z.string().optional(),
      })
      .transform((vm): typeof vm => {
        // One of mirab's flat names in this config dir (`vm/rootfs.ext4`)
        // means the installed image's file, wherever an update put it.
        // All from the one record read above, never read again here: an
        // install that lands between the two would give this VM one
        // version's rootfs and no layers at all.
        const kernel = installedVmPath(configDir, vm.kernel, image),
          rootfs = installedVmPath(configDir, vm.rootfs, image)
        // The layers go with the rootfs, however it was named: the
        // installed image's own rootfs gets the layers read with it; a
        // rootfs that is another installed (or hand-built) image's gets
        // that image's. Only a rootfs of the owner's own gets none unless
        // `layers` names them.
        const layers =
          vm.layers ??
          (rootfs === image.rootfs ? image.layers : layersOfRootfs(rootfs))
        // A store file no record names is a base an update has replaced:
        // its layers are unknown, and it must not boot without them.
        if (!layers && storePath(rootfs))
          throw new Error(
            `vm.rootfs ${rootfs} is a file of mirab's image store that the installed image no longer names (an update replaced it), so its tool layers are unknown; remove vm.kernel and vm.rootfs to use the installed image, or name vm.layers`,
          )
        return { ...vm, kernel, rootfs, ...(layers ? { layers } : {}) }
      })
      .optional(),
    container: z
      .strictObject({
        engine: z.string().default('docker'),
        image: z.string().default('ubuntu:24.04'),
        agent: z.string(),
        memory: z.string().default('2g'),
        cpus: z.string().default('2'),
        pids: z.number().int().default(512),
        egress: z.enum(['auto', 'block', 'allow']).default('auto'),
      })
      .optional(),
    /** `host` level: the dedicated OS user scripts/host-user-setup.sh created. */
    host: z
      .strictObject({
        user: z.string().regex(/^mirab-[a-z0-9-]{1,30}$/),
      })
      .optional(),
  })
}
export type HostConfig = z.infer<ReturnType<typeof hostConfigSchema>>
export type VmConfig = NonNullable<HostConfig['vm']>

/** The `vm` level's backend: Virtualization.framework on macOS, Firecracker elsewhere. */
export const vmBackend = (platform: NodeJS.Platform = process.platform) =>
  platform === 'darwin' ? 'vz' : 'firecracker'

export function vmAvailable(
  vm: VmConfig,
  platform: NodeJS.Platform = process.platform,
) {
  return vmBackend(platform) === 'vz'
    ? vzAvailable({ helper: vm.vz, kernel: vm.kernel, rootfs: vm.rootfs })
    : firecrackerAvailable(vm)
}

/** `vm` with the installed image's files as they are now: its kernel,
 *  rootfs, vz helper and tool layers, when `vm` names mirab's own (in
 *  <config dir>/vm), not an owner's. For a process that starts VMs for a long time (`mirab
 *  runner serve`): the files a `VmConfig` named at its start are removed two
 *  installs later. */
export function refreshVm(configDir: string, vm: VmConfig): VmConfig {
  const image = vmImagePaths(configDir)
  const mine = (path: string) =>
    resolve(path).startsWith(resolve(configDir, 'vm') + '/')
  if (!vm.kernel || !mine(vm.kernel)) return vm
  const layers =
    !vm.layers || vm.layers.every((l) => mine(l.path))
      ? image.layers
      : vm.layers
  return {
    ...vm,
    kernel: image.kernel,
    ...(vm.rootfs && mine(vm.rootfs) ? { rootfs: image.rootfs } : {}),
    ...(vm.vz && mine(vm.vz) ? { vz: image.vz } : {}),
    layers,
  }
}

export type { VmStartOptions } from './firecracker'

/** Boot one microVM with `work` at /workspace (null: no work directory and
 *  nothing of the host's inside), on this platform's backend. */
export function startVm(
  vm: VmConfig,
  work: string | null,
  vmDir: string,
  log?: (line: string) => void,
  platform: NodeJS.Platform = process.platform,
  opts: VmStartOptions = {},
): Promise<Isolation> {
  // `vm.macos` names where the host's macOS base is; a VM boots macOS only
  // when its caller asks for it (opts.macos).
  const { macos: _base, ...linux } = vm
  if (vmBackend(platform) === 'vz')
    return startVz(
      opts.macos
        ? {
            ...linux,
            helper: vm.vz,
            port: 9002,
            macos: opts.macos,
            rootfs: join(opts.macos, 'disk.img'),
          }
        : { ...linux, helper: vm.vz, port: 9002 },
      work,
      vmDir,
      log,
      undefined,
      opts,
    )
  if (opts.macos)
    throw new Error('macOS guests need a Mac with Apple silicon (vz)')
  const cfg: FirecrackerConfig = { ...linux, port: 9002 }
  return startFirecracker(cfg, work, vmDir, log, opts)
}

export async function loadHostConfig(configDir: string): Promise<HostConfig> {
  try {
    return hostConfigSchema(configDir).parse(
      JSON.parse(await readFile(join(configDir, 'isolation.json'), 'utf8')),
    )
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`isolation.json: ${(e as Error).message}`)
  }
}

/** The level a run asks for, before availability: what decides whether the
 *  published VM image is worth fetching. */
export const requestedLevel = (host: HostConfig, req: Request) =>
  req.flag ?? req.job ?? req.profile ?? host.default

/** The `vm` backend's own prerequisites (Firecracker, mke2fs and /dev/kvm;
 *  or the hypervisor on a Mac), which no image download can supply. */
export const vmHostReady = (host: HostConfig) =>
  vmBackend() === 'vz'
    ? vzHostReady()
    : firecrackerHostReady(host.vm?.firecracker ?? defaultFirecracker())

/** `vm` describes the owner's own kernel or rootfs, not the published image
 *  (whose files are mirab's, in <config dir>/vm, whichever version they are). */
const ownImage = (configDir: string, vm: VmConfig | undefined) =>
  !!vm &&
  (!managedVmPath(configDir, vm.kernel) || !managedVmPath(configDir, vm.rootfs))

export interface PreparedVm {
  host: HostConfig
  /** Why the published VM image could not be fetched; `vm` then falls to the next tier. */
  vmUnavailable?: string
  /** The image asked for needs a newer mirab (VmImageIncompatible). */
  vmIncompatible?: boolean
}

/**
 * Load isolation.json and, when this run asks for `vm` and the owner did not
 * point it at their own kernel and rootfs, make sure the published guest
 * image for this mirab version is in <config dir>/vm (downloaded once, then
 * used offline) and describe `vm` with it.
 */
export async function prepareVm(
  configDir: string,
  o: {
    want: boolean
    log?: (line: string) => void
    base?: string
    /** The mirab-guest version to use (`v2026-12-02-1796225574`), even one
     *  older than the installed image. Default: the installed one, else
     *  `latest`. */
    version?: string
    /** Look for a newer `latest` even with an image installed (`prepare`). */
    update?: boolean
    /** The tools whose layers must be installed (ensureVmImage). */
    programs?: readonly string[]
    /** The mirab-guest keys; tests name their own (default GUEST_PUBLIC_KEYS). */
    publicKeys?: GuestPublicKeys
    /** Default: this machine's; null: one with no published image. */
    platform?: VmPlatform | null
    /** The backend's own prerequisites (Firecracker, /dev/kvm) are present. */
    backendReady?: (host: HostConfig) => boolean
    /** The download's bytes as they arrive (ensureVmImage). */
    progress?: (p: VmImageProgress) => void
    /** The caller no longer wants the image (ensureVmImage). */
    signal?: AbortSignal
  },
): Promise<PreparedVm> {
  const host = await loadHostConfig(configDir)
  if (!o.want) return { host }
  if (ownImage(configDir, host.vm)) return { host } // theirs to manage
  const platform = o.platform === undefined ? vmPlatform() : o.platform
  const ready = o.backendReady ?? vmHostReady
  // No Firecracker, /dev/kvm or hypervisor: an image would not help; vmAvailable says what is missing.
  if (platform && !ready(host)) return { host }
  try {
    await ensureVmImage({
      configDir,
      log: o.log,
      base: o.base,
      version: o.version,
      update: o.update,
      programs: o.programs,
      publicKeys: o.publicKeys,
      platform,
      progress: o.progress,
      signal: o.signal,
    })
  } catch (e) {
    if (!(e instanceof VmImageError)) throw e
    return {
      host,
      vmUnavailable: e.message,
      ...(e instanceof VmImageIncompatible ? { vmIncompatible: true } : {}),
    }
  }
  // Load again after the download: without a bundled helper, the vz default looks in <config dir>/vm.
  const fresh = await loadHostConfig(configDir)
  return {
    host: {
      ...fresh,
      vm: fresh.vm ?? hostConfigSchema(configDir).parse({ vm: {} }).vm,
    },
  }
}

export type VmStatus =
  | { available: true }
  | {
      available: false
      reason: 'not_configured' | 'image_missing' | 'backend_unavailable'
      detail: string
    }

/**
 * Whether a VM can boot here right now, without downloading anything.
 * `image_missing` with the published image means prepareVm (the control
 * protocol's `prepare`) fetches it; the next VM would fetch it too.
 */
export async function vmStatus(
  configDir: string,
  o: {
    /** A mirab-guest version the image must be (default: any it can run). */
    version?: string
    publicKeys?: GuestPublicKeys
    /** Default: this machine's; null: one with no published image. */
    platform?: VmPlatform | null
    backendReady?: (host: HostConfig) => boolean
    /** The backend runs this config (vmAvailable). */
    available?: (vm: VmConfig) => boolean
  } = {},
): Promise<VmStatus> {
  const no = (
    reason: 'not_configured' | 'image_missing' | 'backend_unavailable',
    detail: string,
  ): VmStatus => ({ available: false, reason, detail })
  const backend = vmBackend()
  const host = await loadHostConfig(configDir)
  let vm = host.vm
  if (!ownImage(configDir, vm)) {
    const version = o.version,
      platform = o.platform === undefined ? vmPlatform() : o.platform,
      dir = vmImagePaths(configDir).dir
    if (
      !localImageInstalled(configDir) &&
      (!platform ||
        !releaseImageInstalled(configDir, platform, {
          version,
          publicKeys: o.publicKeys,
        }))
    ) {
      if (!platform)
        return no(
          'not_configured',
          `no VM image is published for ${process.platform}-${process.arch}, and ${configDir}/isolation.json names no vm kernel and rootfs (docs/VM.md)`,
        )
      if (!(o.backendReady ?? vmHostReady)(host))
        return no(
          'backend_unavailable',
          backend === 'vz'
            ? `this Mac has no hypervisor for vz (sysctl kern.hv_support is not 1)`
            : `firecracker can't run here: it needs Firecracker, mke2fs and a writable /dev/kvm (docs/VM.md)`,
        )
      return no(
        'image_missing',
        version
          ? `the VM image mirab-guest ${version} (${platform}) is not in ${dir} yet; prepare fetches and verifies it`
          : `no VM image this mirab can run (${platform}) is in ${dir} yet; prepare fetches and verifies the latest mirab-guest`,
      )
    }
    vm ??= hostConfigSchema(configDir).parse({ vm: {} }).vm!
  }
  for (const path of [
    vm!.kernel,
    vm!.rootfs,
    ...(vm!.layers ?? []).map((l) => l.path),
  ])
    if (!existsSync(path)) return no('image_missing', `${path} is missing`)
  if (!(o.available ?? ((v: VmConfig) => vmAvailable(v)))(vm!))
    return no('backend_unavailable', `${backend} can't run here`)
  return { available: true }
}

/** What this machine can do; tests pass their own. */
export interface Probes {
  platform: NodeJS.Platform
  /** The `vm` backend (vmBackend) works with this config. */
  vm(vm: VmConfig): boolean
  oci(engine: string, agent: string, endpoint?: string): boolean
  colima(): ColimaState
  hostUser(user: string): HostUserState
}

export const systemProbes = (): Probes => ({
  platform: process.platform,
  vm: (v) => vmAvailable(v),
  oci: ociAvailable,
  colima: () => detectColima(systemColimaProbe()),
  hostUser: (user) => hostUserState(user, systemProbe()),
})

export interface Detected {
  levels: Level[]
  /** One line per backend that is configured or detected, for `mirab status`. */
  notes: string[]
  colima?: ColimaState
  hostUser?: HostUserState
}

export function detect(host: HostConfig, p: Probes = systemProbes()): Detected {
  const levels: Level[] = [],
    notes: string[] = []
  if (host.vm && p.vm(host.vm)) levels.push('vm')
  let colima: ColimaState | undefined
  if (p.platform === 'darwin') {
    // macOS has no local OCI kernel: containers run inside Colima's VM.
    colima = p.colima()
    notes.push(colimaStatusLine(colima))
    if (host.container && colima.running) {
      if (!colimaMountFor(host.container.agent, colima.mounts, false))
        notes.push(
          `container: agent ${host.container.agent} is outside Colima's mounts`,
        )
      else if (
        p.oci(host.container.engine, host.container.agent, colima.socket)
      )
        levels.push('container')
    }
  } else if (
    host.container &&
    p.oci(host.container.engine, host.container.agent)
  )
    levels.push('container')
  let hostUser: HostUserState | undefined
  if (host.host) {
    hostUser = p.hostUser(host.host.user)
    notes.push(
      hostUser.ok
        ? `host tier: configured, steps run as ${host.host.user} (uid ${hostUser.marker.uid}), LAN ${hostUser.marker.network === 'lan-denied' ? 'denied' : 'not filtered'}`
        : `host tier: not configured (${hostUser.reason}); ${hostUser.fix}`,
    )
    if (hostUser.ok) levels.push('host')
  }
  levels.push('none')
  return { levels, notes, colima, hostUser }
}

export function availableLevels(host: HostConfig, p?: Probes): Level[] {
  return detect(host, p).levels
}

export interface Request {
  flag?: Level
  job?: Level
  profile?: Level
}

/**
 * Resolve a run's isolation. With `vmUnavailable` (the published VM image
 * could not be fetched), a request for `vm` falls to the strongest other
 * tier the floor allows, never to `none`, and the result says so.
 */
export function resolveForHost(
  host: HostConfig,
  req: Request,
  p?: Probes,
  vmUnavailable?: string,
): Resolved {
  const available = availableLevels(host, p)
  const input = {
    ...req,
    hostDefault: host.default,
    floor: host.floor,
    available,
  }
  try {
    return resolveIsolation(input)
  } catch (e) {
    if (
      !vmUnavailable ||
      !(e instanceof IsolationRefused) ||
      requestedLevel(host, req) !== 'vm' ||
      available.includes('vm')
    )
      throw e
    let next: Resolved
    try {
      next = resolveIsolation({ floor: host.floor, available })
    } catch (e2) {
      throw new IsolationRefused(
        `isolation "vm" is unavailable: ${vmUnavailable}; and no other tier can take it: ${(e2 as Error).message}`,
      )
    }
    const source = resolveIsolation({
      ...input,
      available: [...available, 'vm'],
    }).source
    return {
      level: next.level,
      source,
      fallback: `vm image unavailable, fell back to ${next.level}: ${vmUnavailable}`,
    }
  }
}

const BACKEND: Record<Exclude<Level, 'vm'>, string> = {
  container: 'oci',
  host: 'dedicated OS user',
  none: 'none',
}

export const backendName = (level: Level, platform = process.platform) =>
  level === 'vm'
    ? vmBackend(platform)
    : level === 'container' && platform === 'darwin'
      ? 'oci in Colima VM'
      : BACKEND[level]

/** One line for `mirab status` and job logs. */
export function describe(resolved: Resolved, backend?: string) {
  const line = `isolation: ${labelFor(resolved.level, backend ?? backendName(resolved.level))}, requested by ${resolved.source}`
  return resolved.fallback ? `${line} (${resolved.fallback})` : line
}

export async function startIsolation(
  level: Level,
  host: HostConfig,
  work: string,
  vmDir: string,
  log?: (line: string) => void,
  p: Probes = systemProbes(),
): Promise<Isolation | null> {
  if (level === 'vm') return startVm(host.vm!, work, vmDir, log, p.platform)
  if (level === 'container') {
    const c: OciConfig = host.container!
    if (p.platform !== 'darwin') return startOci(c, work, log)
    const colima = p.colima()
    if (!colima.running)
      throw new Error(`container: ${colima.reason}; ${colima.fix}`)
    if (!colimaMountFor(work, colima.mounts, true))
      throw new Error(
        `container: ${work} is not inside a writable Colima mount (${colima.mounts.map((m) => m.location).join(', ')}). ` +
          `To fix: add it under mounts in ~/.colima/default/colima.yaml, then colima restart`,
      )
    return startOci(
      { ...c, host: colima.socket, where: `Colima ${colima.vmType} VM` },
      work,
      log,
    )
  }
  if (level === 'host') {
    const s = p.hostUser(host.host!.user)
    if (!s.ok) throw new Error(`host tier: ${s.reason}; ${s.fix}`)
    return startHostUser(s.marker, work, log)
  }
  return null // none: the runner keeps its existing local execution
}

export function statusLines(
  host: HostConfig,
  requested: Request = {},
  p: Probes = systemProbes(),
) {
  const found = detect(host, p),
    available = found.levels
  const lines = [
    ...(host.vm
      ? [
          vmBackend(p.platform) === 'vz'
            ? vzNetworkStatusLine(host.vm.egress, vzNetworkState())
            : networkStatusLine(host.vm.egress, networkState()),
        ]
      : []),
    ...found.notes,
    `isolation backends available: ${available.filter((l) => l !== 'none').join(', ') || 'none'}`,
    `isolation floor: ${host.floor ?? 'none set'}`,
    `isolation host default: ${host.default ?? 'none set'}`,
  ]
  try {
    const r = resolveIsolation({
      ...requested,
      hostDefault: host.default,
      floor: host.floor,
      available,
    })
    lines.push(describe(r, backendName(r.level, p.platform)))
  } catch (e) {
    lines.push(`isolation: refused (${(e as Error).message})`)
  }
  return lines
}

/** Called once before a session starts: one that cannot isolate does not start. */
export function assertCanIsolate(
  host: HostConfig,
  flag?: Level,
  p?: Probes,
  vmUnavailable?: string,
) {
  try {
    return resolveForHost(host, { flag }, p, vmUnavailable)
  } catch (e) {
    const message = (e as Error).message
    // Only the "nothing available" case needs the how-to-fix text; a floor or
    // availability refusal already says exactly what is wrong.
    throw new Error(
      message.includes('no isolation backend')
        ? `${message}. This runner would run workflow steps with no isolation. ` +
            `Fix it by describing a microVM, container or host-user backend in <config dir>/isolation.json ` +
            `(see FINDINGS.md), or start with --isolation none to run unisolated on purpose.`
        : message,
    )
  }
}

/** The VM this machine runs (the published image, fetched on first use), or why not. */
export async function requireVm(
  configDir: string,
  log?: (line: string) => void,
  /** A mirab-guest version to use (default: the installed image, else the
   *  latest). */
  version?: string,
  /** The caller no longer wants the VM: a download only it wanted stops. */
  signal?: AbortSignal,
  /** The tools this VM runs (`codex`): a layer of the installed image that
   *  isn't on this machine yet is fetched first, with the layers it needs.
   *  Default: the image as it is installed. */
  programs?: readonly string[],
): Promise<VmConfig> {
  // Fetched on first use; later runs find it installed.
  const { host, vmUnavailable } = await prepareVm(configDir, {
    want: true,
    log,
    version,
    signal,
    programs,
  })
  if (vmUnavailable) throw new Error(vmUnavailable)
  if (!host.vm || !vmAvailable(host.vm))
    throw new Error(
      vmBackend() === 'vz'
        ? 'A VM needs a working vz setup: the published guest image and mirab-vz helper (fetched on first use), or `vm` (kernel, rootfs, vz helper) in <config dir>/isolation.json (docs/VM.md)'
        : 'A VM needs a working Firecracker setup: Firecracker (shipped next to mirab in the npm package; else on PATH or `vm.firecracker` in <config dir>/isolation.json), mke2fs, and an accessible /dev/kvm (docs/VM.md)',
    )
  return host.vm
}
