// VERBATIM from addiscorp/mirab main at 24cd6b0 (mirab 0.2.3, guest protocol
// 2), the last mirab before the layered image: src/isolation/image.ts. Only its imports of
// package.json and ./session are repointed. src/isolation/image-two-mirabs.test.ts
// runs it against a config dir the current mirab has installed into, to
// prove a shipped protocol-2 mirab keeps working there. Never edit it to
// make a test pass: it stands for binaries that are already on machines.
// The published microVM guest image, mirab-guest: a rolling release built by
// guest.yml for each VM platform (src/isolation/guest-image.ts has its
// versions, layout and signature), fetched here on first VM use into
// <config dir>/vm/, so `mirab spawn --vm` works without building anything.
//
// mirab resolves mirab-guest/latest.json (or a version it was told to use),
// fetches that version's manifest and signature, and verifies the signature
// with the key in its own source before trusting any field. The manifest must
// name that version and a guest protocol and minimum mirab this copy meets;
// then every file is checked against its sha256 (compressed and unpacked)
// before it replaces anything. At boot the guest agent handshake
// (session.ts checkGuestProtocol) checks the protocol once more.
//
// An installed, compatible image is used offline. `prepare` (update: true)
// looks for a newer `latest`: it never installs one older than the installed
// image unless that version is named, and keeps the installed image, saying
// why, when `latest` can't be reached or this mirab can't run it. On macOS a
// packaged mirab carries its own mirab-vz (libexec/, bundledVz) and never
// downloads the manifest's.
import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  constants,
  createWriteStream,
  existsSync,
  readFileSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { z } from 'zod'
import pkg from '../../../package.json'
import {
  GUEST_FLOOR,
  GUEST_PUBLIC_KEY,
  GUEST_STALE_DAYS,
  guestLatestSchema,
  guestManifestSchema,
  guestVersionEpoch,
  guestVersionSchema,
  incompatibility,
  keyFingerprint,
  newerGuestVersion,
  protocolLatestPath,
  verifyGuestSignature,
  type GuestFileEntry,
  type GuestManifest,
} from './guest-image'
import { GUEST_PROTOCOL } from './session'

/** Where mirab's releases live. */
export const RELEASES = 'https://mirab-releases.addis.gg'
/** Where mirab-guest lives: the same bucket, its own prefix (APS 12). */
export const GUEST_RELEASES = `${RELEASES}/mirab-guest`
export const MIRAB_VERSION: string = pkg.version

/** What a mirab's `lib/` says about how it was released. */
export interface ReleaseStamp {
  /** lib/release.json exists: this is a packaged mirab (scripts/package.sh). */
  packaged: boolean
  /** The release it was packaged as; undefined unpackaged or damaged. */
  release?: string
  /** `guest_key`: the fingerprint of the mirab-guest key it was packaged
   *  with (GUEST_PUBLIC_KEY's, or the stamp is damaged). */
  guestKey?: string
  /** `guest_floor`: the mirab-guest `latest` when it was packaged. */
  guestFloor?: string
  /** Why the stamp can't be trusted: it exists but can't be read or parsed,
   *  or names a guest key this source doesn't hold. Every image is refused. */
  damaged?: string
  /** `<lib>/../libexec/mirab-vz` when packaged and executable. */
  bundledVz?: string
}

const stampSchema = z.object({
  version: z.string().min(1),
  guest_key: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** The verified `latest` when it was packaged: no older image is taken
   *  from a pointer. */
  guest_floor: guestVersionSchema.optional(),
})

/** Read `<lib>/release.json`, the stamp scripts/package.sh writes. Only a
 *  missing file means "not packaged" (a checkout, the npm library). A stamp
 *  that exists but is empty, cut short, unreadable or malformed, or that
 *  names another guest key than this source's, fails closed: every VM image
 *  is refused, and it says why. */
export function readStamp(
  lib: string | undefined,
  publicKey = GUEST_PUBLIC_KEY,
): ReleaseStamp {
  if (!lib) return { packaged: false }
  const path = join(lib, 'release.json')
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return { packaged: false }
    return damaged(lib, `${path} can't be read: ${(e as Error).message}`)
  }
  let parsed: z.infer<typeof stampSchema>
  try {
    parsed = stampSchema.parse(JSON.parse(text))
  } catch (e) {
    return damaged(
      lib,
      `${path} is malformed: ${(e as Error).message.split('\n')[0]}`,
    )
  }
  const key = keyFingerprint(publicKey)
  if (parsed.guest_key && parsed.guest_key !== key)
    return damaged(
      lib,
      `${path} names guest key ${parsed.guest_key}, but this mirab's source holds ${key}`,
    )
  return {
    packaged: true,
    release: parsed.version,
    ...(parsed.guest_key ? { guestKey: parsed.guest_key } : {}),
    ...(parsed.guest_floor ? { guestFloor: parsed.guest_floor } : {}),
    bundledVz: executable(join(lib, '..', 'libexec', 'mirab-vz')),
  }
}

const damaged = (lib: string, why: string): ReleaseStamp => ({
  packaged: true,
  damaged: why,
  bundledVz: executable(join(lib, '..', 'libexec', 'mirab-vz')),
})

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK)
    return path
  } catch {
    return undefined
  }
}

/** This copy's stamp. No `lib` where this module runs bundled under Node
 *  (the spawn worker), which has no `import.meta.dir` and no VM code. */
const STAMP: ReleaseStamp = readStamp(
  (() => {
    try {
      return join(import.meta.dir, '..', '..')
    } catch {
      return undefined
    }
  })(),
)

/** The release this copy of mirab was installed from (`0.1.0-canary-abc1234`):
 *  the release workflow stamps release.json into what it ships. From a
 *  checkout there is none, and the package version stands in. */
export const MIRAB_RELEASE: string = STAMP.release ?? pkg.version

/** The guest key this copy's stamp names (lib/release.json `guest_key`):
 *  GUEST_PUBLIC_KEY's fingerprint in a packaged mirab, undefined elsewhere. */
export const GUEST_KEY_STAMPED: string | undefined = STAMP.guestKey

/** The oldest mirab-guest this copy takes from a `latest` pointer: the
 *  newer of GUEST_FLOOR and its stamp's `guest_floor`. */
export const GUEST_FLOOR_IN_FORCE: string = STAMP.guestFloor
  ? newerGuestVersion(GUEST_FLOOR, STAMP.guestFloor)
  : GUEST_FLOOR

/** Why this copy's lib/release.json can't be trusted, if it can't. */
export const VM_STAMP_DAMAGED: string | undefined = STAMP.damaged

/** The mirab-vz shipped in a packaged mirab for macOS (scripts/package.sh:
 *  `libexec/mirab-vz`, next to Bun), which the app embedding mirab signs
 *  with its own identity. Undefined outside a packaged mirab, or where there
 *  is none (Linux). */
export const bundledVz = (): string | undefined => STAMP.bundledVz

/** The vz helper `vm` runs when isolation.json names none: the one shipped
 *  with mirab, else the published one in <config dir>/vm when it was
 *  fetched, else `mirab-vz` on PATH (scripts/build-vz-helper.sh). */
export function defaultVz(configDir: string, bundled = bundledVz()): string {
  if (bundled) return bundled
  const fetched = vmImagePaths(configDir).vz
  return existsSync(fetched) ? fetched : 'mirab-vz'
}

/** Where the guest kernel, rootfs, (macOS) vz helper and macOS guest agent live, published or
 *  built by `bun run vm:image`; `vm` uses them when isolation.json names no
 *  other files. */
export function vmImagePaths(configDir: string) {
  const dir = join(configDir, 'vm')
  return {
    dir,
    kernel: join(dir, 'vmlinux'),
    rootfs: join(dir, 'rootfs.ext4'),
    vz: join(dir, 'mirab-vz'),
    /** The guest agent macOS guests run (mirab image pull macos installs it). */
    agent: join(dir, 'mirab-guest-agent-macos'),
    record: join(dir, 'image.json'),
  }
}

/** The VM platforms mirab-guest publishes, and the file each role is built as. */
export const VM_PLATFORMS = {
  'linux-x64': { kernel: 'vmlinux', rootfs: 'rootfs.ext4' },
  'darwin-x64': { kernel: 'bzImage', rootfs: 'rootfs.ext4', vz: 'mirab-vz' },
  'darwin-arm64': {
    kernel: 'Image',
    rootfs: 'rootfs.ext4',
    vz: 'mirab-vz',
    agent: 'mirab-guest-agent',
  },
} as const
export type VmPlatform = keyof typeof VM_PLATFORMS
export type VmRole = 'kernel' | 'rootfs' | 'vz' | 'agent'

export const vmPlatform = (
  platform: string = process.platform,
  arch: string = process.arch,
): VmPlatform | undefined =>
  `${platform}-${arch}` in VM_PLATFORMS
    ? (`${platform}-${arch}` as VmPlatform)
    : undefined

export type VmFileEntry = GuestFileEntry
export type VmManifest = GuestManifest

const hex = z.string().regex(/^[0-9a-f]{64}$/)
const size = z.number().int().nonnegative()

/** <config dir>/vm/image.json for a published image (`bun run vm:image` writes
 *  its own shape). A record from before mirab-guest (a mirab release's own
 *  image) doesn't parse, so that image counts as not installed. */
const recordSchema = z.object({
  source: z.literal('release'),
  name: z.literal('mirab-guest'),
  version: guestVersionSchema,
  platform: z.string(),
  protocol: z.number().int(),
  min_mirab: z.string(),
  commit: z.string(),
  /** sha256 of the signed manifest it was installed from. */
  manifest: hex,
  /** Fingerprint of the key that manifest verified with: after a key
   *  rotation, an image installed under the old key is fetched again. */
  key: hex,
  files: z.record(z.string(), z.object({ sha256: hex, size })),
})
type ImageRecord = z.infer<typeof recordSchema>

export class VmImageError extends Error {}
/** The image this mirab was asked for, or the newest one for its guest
 *  protocol, needs a newer mirab: updating mirab is the fix, not a retry. */
export class VmImageIncompatible extends VmImageError {
  constructor(
    message: string,
    /** The mirab-guest version that needs a newer mirab. */
    readonly version: string,
  ) {
    super(message)
  }
}

/** What the next tier hint says when no image could be fetched. */
export const VM_IMAGE_FALLBACK_HINT =
  'connect and retry, build the image yourself (docs/VM.md), or use --isolation container|host'

/** The record of what is in <config dir>/vm. A file that isn't JSON (cut by a
 *  crash, or empty) is no record: the image counts as not installed, and the
 *  next `prepare` or VM start installs it again. Only valid JSON that isn't a
 *  release record is a hand-built image (`bun run vm:image`). */
function readRecord(configDir: string): ImageRecord | 'local' | undefined {
  const path = vmImagePaths(configDir).record
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if ((raw as { source?: unknown }).source !== 'release') return 'local'
  const parsed = recordSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

const rolesOf = (platform: VmPlatform) =>
  Object.keys(VM_PLATFORMS[platform]) as VmRole[]
/** Roles an image may lack: one without the macOS guest agent still runs
 *  Linux VMs (`mirab image pull macos` says why it can't go on). */
const OPTIONAL_ROLES: VmRole[] = ['agent']
/** The roles fetched from the bucket: all but the vz helper when mirab ships
 *  its own. */
const fetchedRoles = (platform: VmPlatform, bundled: string | undefined) =>
  rolesOf(platform).filter((r) => !(r === 'vz' && bundled))
const requiredRoles = (platform: VmPlatform, bundled: string | undefined) =>
  fetchedRoles(platform, bundled).filter((r) => !OPTIONAL_ROLES.includes(r))

/** What an image is checked with; tests name their own. */
export interface ReleaseTrust {
  /** The mirab-guest public key (PEM). Default: GUEST_PUBLIC_KEY. */
  publicKey?: string
  /** Default: the mirab-vz shipped with mirab (bundledVz); null: none. */
  bundledVz?: string | null
  /** Default: why this copy's stamp is damaged (VM_STAMP_DAMAGED); null:
   *  not damaged. A damaged stamp refuses every image. */
  stampDamaged?: string | null
  /** The oldest version taken from a pointer. Default: GUEST_FLOOR_IN_FORCE. */
  floor?: string
}
const trustOf = (o: ReleaseTrust) => ({
  floor: o.floor ?? GUEST_FLOOR_IN_FORCE,
  publicKey: o.publicKey ?? GUEST_PUBLIC_KEY,
  bundled: o.bundledVz === undefined ? bundledVz() : (o.bundledVz ?? undefined),
  damaged:
    o.stampDamaged === undefined
      ? VM_STAMP_DAMAGED
      : (o.stampDamaged ?? undefined),
})

/** The installed published image, when this mirab can run it and its files
 *  are all there (cheap: sizes); `version` asks for that one only. */
function installedImage(
  configDir: string,
  platform: VmPlatform | undefined,
  trust: Pick<ReturnType<typeof trustOf>, 'publicKey' | 'bundled' | 'damaged'>,
  version?: string,
): ImageRecord | undefined {
  const record = readRecord(configDir)
  if (!platform || !record || record === 'local') return undefined
  // A damaged stamp trusts no image, installed or not.
  if (trust.damaged) return undefined
  if (record.platform !== platform) return undefined
  if (record.key !== keyFingerprint(trust.publicKey)) return undefined
  if (version && record.version !== version) return undefined
  if (incompatibility(record, GUEST_PROTOCOL)) return undefined
  const paths = vmImagePaths(configDir)
  const intact = requiredRoles(platform, trust.bundled).every((role) => {
    try {
      return statSync(paths[role]).size === record.files[role]?.size
    } catch {
      return false
    }
  })
  return intact ? record : undefined
}

/** The mirab-guest version installed in <config dir>/vm, if any. */
export function installedGuestVersion(configDir: string): string | undefined {
  const record = readRecord(configDir)
  return record && record !== 'local' ? record.version : undefined
}

/** A published image this mirab can run is installed and intact (cheap:
 *  sizes); `version` asks for that mirab-guest version only. */
export function releaseImageInstalled(
  configDir: string,
  platform = vmPlatform(),
  o: { version?: string } & ReleaseTrust = {},
): boolean {
  return !!installedImage(configDir, platform, trustOf(o), o.version)
}

/** What `prepare` would fetch, without fetching the files: the control
 *  protocol's `image_info`. */
export interface GuestImageInfo {
  /** The version `prepare` would install (the named one, or `latest`'s). */
  version: string
  /** This mirab can run it. */
  compatible: boolean
  /** Why not, or why `prepare` would keep the installed image instead. */
  detail?: string
  /** Compressed bytes to download, and bytes on disk once unpacked, for
   *  this machine's platform (without a mirab-vz this copy ships itself). */
  downloadBytes: number
  diskBytes: number
  /** The version installed now, if any; `current`: it is this one. */
  installed?: string
  current: boolean
}

/** Resolve the version `prepare` would install and read its signed manifest
 *  (no image file is fetched). Throws VmImageError as `prepare` would. */
export async function guestImageInfo(
  o: {
    configDir: string
    version?: string
    platform?: VmPlatform
    base?: string
  } & ReleaseTrust,
): Promise<GuestImageInfo> {
  const platform = o.platform ?? vmPlatform()
  if (!platform)
    throw new VmImageError(
      `no VM image is published for ${process.platform}-${process.arch}`,
    )
  if (o.version !== undefined && guestVersionEpoch(o.version) === undefined)
    throw new VmImageError(`${o.version} is not a mirab-guest version`)
  const trust = trustOf(o)
  const installed = installedGuestVersion(o.configDir)
  const logs: string[] = []
  const resolveOnce = (version: string | undefined) =>
    resolveGuest(
      {
        configDir: o.configDir,
        version,
        platform,
        ...trust,
        base: o.base ?? GUEST_RELEASES,
        log: (l) => logs.push(l),
      },
      AbortSignal.timeout(60_000),
    )
  let r: Resolution
  try {
    r = await resolveOnce(o.version)
  } catch (e) {
    if (!(e instanceof VmImageIncompatible)) throw e
    return {
      version: e.version,
      compatible: false,
      detail: e.message,
      downloadBytes: 0,
      diskBytes: 0,
      ...(installed ? { installed } : {}),
      current: false,
    }
  }
  if (r.kind !== 'manifest') {
    // prepare would keep the installed image (or it is already the one):
    // nothing to download, described from its record, offline.
    const record = readRecord(o.configDir)
    if (!record || record === 'local')
      throw new VmImageError('no installed mirab-guest to describe')
    return {
      version: record.version,
      compatible: true,
      ...(r.kind === 'keep' ? { detail: r.why } : {}),
      downloadBytes: 0,
      diskBytes: Object.values(record.files).reduce((n, f) => n + f.size, 0),
      installed: record.version,
      current: true,
    }
  }
  const m = r
  const roles = fetchedRoles(platform, trust.bundled).filter((x) => m.files[x])
  return {
    version: m.version,
    compatible: true,
    downloadBytes: roles.reduce((n, x) => n + m.files[x]!.size, 0),
    diskBytes: roles.reduce((n, x) => n + m.files[x]!.unpacked.size, 0),
    ...(installed ? { installed } : {}),
    current: installed === m.version,
  }
}

/** `bun run vm:image` (or another hand build) owns <config dir>/vm: never overwrite it. */
export const localImageInstalled = (configDir: string) =>
  readRecord(configDir) === 'local'

export interface EnsureOptions extends ReleaseTrust {
  configDir: string
  /** A mirab-guest version to use (`v2026-12-02-1796225574`), installed even
   *  when older than the one in place (a rollback). Default: `latest`. */
  version?: string
  /** Look for a newer `latest` even with a usable image installed (`prepare`
   *  does; a VM start doesn't, and runs offline). */
  update?: boolean
  /** Default: this machine's; null: a machine with no published image. */
  platform?: VmPlatform | null
  /** The mirab-guest root (GUEST_RELEASES); tests point it at a fake. */
  base?: string
  log?: (line: string) => void
  /** Bytes as they arrive, for a progress bar: at most once per whole
   *  percent of each file, and once when it is complete. A caller that joins
   *  a download already under way sees it from that point on. */
  progress?: (p: VmImageProgress) => void
  /** This caller no longer wants the image (its client left). The download
   *  stops, and its stage is removed, once no caller wants it. */
  signal?: AbortSignal
  /** No byte for this long fails the download (default 60 s). */
  idleMs?: number
}

/** How far a download is, in compressed bytes (what crosses the network). */
export interface VmImageProgress {
  role: VmRole
  done: number
  total: number
  /** Over every file of the image. */
  imageDone: number
  imageTotal: number
}

type EnsureResult = 'installed' | 'downloaded' | 'local'

/** One download per config dir, version and platform in this process: every
 *  caller (`prepare`, a task's VM start, `mirab spawn --vm`) joins it. */
interface Flight {
  done: Promise<EnsureResult>
  stop: AbortController
  callers: Set<{
    log?: (line: string) => void
    progress?: (p: VmImageProgress) => void
  }>
}
const flights = new Map<string, Flight>()

/**
 * Make sure <config dir>/vm holds a mirab-guest image this mirab can run:
 * nothing to do when one is installed (offline is fine) unless `update` or a
 * `version` other than the installed one asks for more; otherwise resolve
 * the version, verify its signed manifest, download, verify and install it.
 * Throws VmImageError with the reason and the fallback when it cannot.
 *
 * Callers at the same time share one download: in this process through
 * `flights`, across processes through a lock file in <config dir>/vm, whose
 * holder downloads while the others wait and then find the image installed.
 */
export async function ensureVmImage(o: EnsureOptions): Promise<EnsureResult> {
  const platform = o.platform === undefined ? vmPlatform() : o.platform
  // A hand-built image is used wherever it is, published platform or not.
  if (localImageInstalled(o.configDir)) return 'local'
  if (!platform)
    throw new VmImageError(
      `no VM image is published for ${process.platform}-${process.arch} (published: ${Object.keys(VM_PLATFORMS).join(', ')})`,
    )
  if (o.version !== undefined && guestVersionEpoch(o.version) === undefined)
    throw new VmImageError(
      `${o.version} is not a mirab-guest version (v<YYYY-MM-DD in MST>-<unix epoch seconds>)`,
    )
  const trust = trustOf(o)
  if (trust.damaged)
    throw new VmImageError(
      `refusing every VM image: this mirab's release stamp is damaged (${trust.damaged}); reinstall mirab`,
    )
  const installed = installedImage(o.configDir, platform, trust, o.version)
  if (installed && (o.version || !o.update)) {
    await sweepStages(vmImagePaths(o.configDir).dir)
    return 'installed'
  }
  if (o.signal?.aborted) throw cancelled()

  const key = JSON.stringify([
    resolve(o.configDir),
    o.version ?? 'latest',
    platform,
    keyFingerprint(trust.publicKey),
    trust.bundled ?? null,
  ])
  let flight = flights.get(key)
  if (!flight) {
    const callers: Flight['callers'] = new Set()
    const stop = new AbortController()
    const f: Flight = {
      callers,
      stop,
      done: download(
        {
          configDir: o.configDir,
          version: o.version,
          update: !!o.update,
          platform,
          ...trust,
          base: o.base ?? GUEST_RELEASES,
          idleMs: o.idleMs ?? 60_000,
          log: (line) => {
            for (const c of callers) c.log?.(line)
          },
          progress: (p) => {
            for (const c of callers) c.progress?.(p)
          },
        },
        stop.signal,
      ).finally(() => {
        if (flights.get(key) === f) flights.delete(key)
      }),
    }
    flights.set(key, f)
    flight = f
  }
  const me = { log: o.log, progress: o.progress }
  flight.callers.add(me)
  const f = flight
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      f.done,
      new Promise<EnsureResult>((settle, reject) => {
        if (!o.signal) return
        onAbort = () => {
          f.callers.delete(me)
          if (f.callers.size > 0) return reject(cancelled())
          // The last caller that wanted it left: stop the download, let the
          // next caller start a new one, and answer once its stage is gone.
          if (flights.get(key) === f) flights.delete(key)
          f.stop.abort(cancelled())
          f.done.then(settle, () => reject(cancelled()))
        }
        o.signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    f.callers.delete(me)
    if (onAbort) o.signal!.removeEventListener('abort', onAbort)
  }
}

const cancelled = () =>
  new VmImageError('the VM image download was cancelled: no one wants it now')

const STAGE = '.download-'
const LOCK = '.lock'
/** A lock whose holder hasn't touched it for this long is stale, even if its
 *  pid is alive (a reboot can give the pid to another process). */
const LOCK_STALE_MS = 5 * 60_000

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A stage is `.download-<pid>-XXXXXX`: whose it is, or undefined for a
 *  stage named before stages carried their pid. */
const stageOwner = (name: string) => {
  const m = /^\.download-(\d+)-/.exec(name)
  return m ? Number(m[1]) : undefined
}

/** Remove download stages no live process is writing: a stage whose pid is
 *  gone (a kill, a power cut), or an unnamed one older than an hour. Never
 *  another live process's stage, so two downloads can't break each other. */
async function sweepStages(dir: string) {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  await Promise.all(
    names
      .filter((n) => n.startsWith(STAGE))
      .map(async (n) => {
        const pid = stageOwner(n)
        const path = join(dir, n)
        if (pid !== undefined) {
          if (pidAlive(pid)) return
        } else {
          try {
            if (Date.now() - statSync(path).mtimeMs < 3_600_000) return
          } catch {
            return
          }
        }
        await rm(path, { recursive: true, force: true })
      }),
  )
}

/** What a lock file says: `<pid> <token>`. */
const lockOf = (text: string) => {
  const [pid, token] = text.trim().split(' ')
  const n = Number(pid)
  return Number.isInteger(n) && n > 0 && token ? { pid: n, token } : undefined
}

/** The lock at `path` is held: a live pid that touched it recently. */
function lockLive(path: string): boolean {
  try {
    const held = lockOf(readFileSync(path, 'utf8'))
    const fresh = Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS
    return !!held && fresh && pidAlive(held.pid)
  } catch {
    return false
  }
}

/** Take <dir>/.lock, waiting while another live process holds it. Returns
 *  its touch and its release.
 *
 *  The lock never exists without its owner in it: the pid and a token are
 *  written to a file of our own, which is then hard-linked to `.lock` (EEXIST
 *  when someone holds it). A dead holder's lock is removed by breakStale. */
async function takeLock(dir: string, signal: AbortSignal) {
  const path = join(dir, LOCK)
  const token = randomBytes(8).toString('hex')
  const mine = `${process.pid} ${token}\n`
  for (;;) {
    if (signal.aborted) throw signal.reason
    const own = join(dir, `${LOCK}.${process.pid}.${token}`)
    await writeFile(own, mine, { mode: 0o600 })
    let won = false
    try {
      await link(own, path)
      won = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    } finally {
      await rm(own, { force: true })
    }
    if (won) {
      let touched = Date.now()
      return {
        /** The holder is still at it (keeps the lock from looking stale);
         *  at most once every 10 s. */
        touch: () => {
          if (Date.now() - touched < 10_000) return
          touched = Date.now()
          const now = new Date()
          utimes(path, now, now).catch(() => {})
        },
        release: async () => {
          try {
            if ((await readFile(path, 'utf8')) === mine)
              await rm(path, { force: true })
          } catch {}
        },
      }
    }
    if (!lockLive(path)) {
      // Its holder is gone: take its lock away (one waiter at a time), and
      // only then try again.
      await breakStale(dir)
      continue
    }
    await lockReleased(dir, signal)
  }
}

/** Remove <dir>/.lock when its holder is gone. Waiters do this one at a time,
 *  under `.lock.break` (taken the same way as the lock), and only after
 *  reading the lock again under it: so a waiter that judged an old lock stale
 *  can never remove a fresh one another waiter took in between. The break
 *  lock is held for two file operations; one older than 10 s is a breaker
 *  that died, and is removed. */
async function breakStale(dir: string) {
  const path = join(dir, LOCK)
  const brk = join(dir, `${LOCK}.break`)
  const own = join(
    dir,
    `${LOCK}.break.${process.pid}.${randomBytes(6).toString('hex')}`,
  )
  await writeFile(own, `${process.pid}\n`, { mode: 0o600 })
  try {
    await link(own, brk)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    try {
      if (Date.now() - statSync(brk).mtimeMs > 10_000)
        await rm(brk, { force: true })
    } catch {}
    // Another waiter is breaking it: give it a moment.
    await new Promise((r) => setTimeout(r, 20))
    return
  } finally {
    await rm(own, { force: true })
  }
  try {
    // Only a lock that is there and stale: a missing one may be about to be
    // taken by the waiter that broke it last, and must not be removed then.
    if (existsSync(path) && !lockLive(path)) await rm(path, { force: true })
  } finally {
    await rm(brk, { force: true })
  }
}

/** Resolves when <dir>/.lock goes away or its holder dies: woken by the
 *  directory changing, and every few seconds to notice a holder that died. */
function lockReleased(dir: string, signal: AbortSignal): Promise<void> {
  return new Promise((done, fail) => {
    const finish = (e?: unknown) => {
      watcher?.close()
      clearInterval(timer)
      signal.removeEventListener('abort', aborted)
      if (e) fail(e)
      else done()
    }
    const check = () => {
      if (!lockLive(join(dir, LOCK))) finish()
    }
    const aborted = () => finish(signal.reason)
    let watcher: FSWatcher | undefined
    try {
      watcher = watch(dir, check)
    } catch {}
    const timer = setInterval(check, 2_000)
    signal.addEventListener('abort', aborted, { once: true })
    check()
  })
}

interface DownloadOptions {
  configDir: string
  /** Named, or undefined for `latest`. */
  version: string | undefined
  /** Look past an installed image for a newer `latest`. */
  update: boolean
  platform: VmPlatform
  publicKey: string
  bundled: string | undefined
  damaged: string | undefined
  floor: string
  base: string
  idleMs: number
  log: (line: string) => void
  progress: (p: VmImageProgress) => void
}

async function download(
  o: DownloadOptions,
  signal: AbortSignal,
): Promise<EnsureResult> {
  const paths = vmImagePaths(o.configDir)
  await mkdir(paths.dir, { recursive: true, mode: 0o700 })
  const lock = await takeLock(paths.dir, signal)
  try {
    // Another process may have installed it while this one waited.
    if (localImageInstalled(o.configDir)) return 'local'
    const now = installedImage(
      o.configDir,
      o.platform,
      { publicKey: o.publicKey, bundled: o.bundled, damaged: o.damaged },
      o.version,
    )
    if (now && (o.version || !o.update)) return 'installed'
    await sweepStages(paths.dir)

    // Every fetch and every body stops on `signal`, or when no byte has come
    // for idleMs.
    // Every chunk also tells other processes this holder is alive, however
    // slow the link (`touch` limits itself to once every 10 s).
    const watchdog = idle(o.idleMs, signal, lock.touch)
    try {
      return await fetchAndInstall(o, paths, watchdog)
    } catch (e) {
      throw watchdog.why() ?? e
    } finally {
      watchdog.end()
    }
  } finally {
    await lock.release()
  }
}

/** An AbortSignal that fires with `outer`, or after `ms` without a `kick`. */
function idle(ms: number, outer: AbortSignal, onBytes: () => void) {
  const c = new AbortController()
  let reason: VmImageError | undefined
  const fire = (why: VmImageError) => {
    reason ??= why
    c.abort(why)
  }
  const onOuter = () =>
    fire(outer.reason instanceof VmImageError ? outer.reason : cancelled())
  if (outer.aborted) onOuter()
  else outer.addEventListener('abort', onOuter, { once: true })
  let timer = setTimeout(() => {}, 0)
  const kick = () => {
    onBytes()
    clearTimeout(timer)
    timer = setTimeout(
      () =>
        fire(
          new VmImageError(
            `the VM image download stalled: no bytes for ${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`}; ${VM_IMAGE_FALLBACK_HINT}`,
          ),
        ),
      ms,
    )
  }
  kick()
  return {
    signal: c.signal,
    kick,
    why: () => reason,
    end: () => {
      clearTimeout(timer)
      outer.removeEventListener('abort', onOuter)
    },
  }
}

/** GET `url` as bytes; undefined on a 404. Network trouble is `offline`. */
async function getBytes(
  url: string,
  signal: AbortSignal | undefined,
  offline: (why: string) => VmImageError,
): Promise<Buffer | undefined> {
  let res: Response
  try {
    res = await fetch(url, { signal })
  } catch (e) {
    throw offline((e as Error).message)
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    return undefined
  }
  if (!res.ok) throw offline(`HTTP ${res.status}`)
  try {
    return Buffer.from(await res.arrayBuffer())
  } catch (e) {
    throw offline((e as Error).message)
  }
}

interface ResolveOptions {
  configDir: string
  version: string | undefined
  platform: VmPlatform
  publicKey: string
  bundled: string | undefined
  damaged: string | undefined
  floor: string
  base: string
  log: (line: string) => void
}

/** What resolving a version came to: keep the installed image (and why), it
 *  is already the one, or this signed, verified manifest. */
type Resolution =
  | { kind: 'keep'; why: string }
  | { kind: 'current' }
  | {
      kind: 'manifest'
      version: string
      url: string
      manifest: VmManifest
      manifestSha: string
      files: Partial<Record<VmRole, VmFileEntry>>
    }

/**
 * Which image to install: the named version, or the one this mirab's guest
 * protocol's `latest` points at (protocol-<N>/latest.json, so an older mirab
 * still finds the newest image it can run). A pointer is only a hint: it is
 * refused below this mirab's floor or below the version the install record
 * names, and its manifest must be signed by this mirab's key, name that
 * version, and be one this mirab can run. With an image installed, anything
 * short of a better image keeps it (`keep`, with the reason).
 */
async function resolveGuest(
  o: ResolveOptions,
  signal: AbortSignal | undefined,
): Promise<Resolution> {
  const { platform, publicKey, bundled, base, log } = o
  if (o.damaged)
    throw new VmImageError(
      `refusing every VM image: this mirab's release stamp is damaged (${o.damaged}); reinstall mirab`,
    )
  const installed = installedImage(o.configDir, platform, {
    publicKey,
    bundled,
    damaged: o.damaged,
  })
  // The downgrade floor is what the record says was installed, intact or
  // not: a missing file must not open the door to an older image.
  const recorded = installedGuestVersion(o.configDir)
  const keep = (why: string): Resolution => ({ kind: 'keep', why })
  const offline = (url: string) => (why: string) =>
    new VmImageError(
      `could not fetch the VM image (mirab-guest ${o.version ?? 'latest'}, ${platform}) from ${url}: ${why}; ${VM_IMAGE_FALLBACK_HINT}`,
    )

  let version = o.version
  if (!version) {
    const url = `${base}/${protocolLatestPath(GUEST_PROTOCOL)}`
    let latest: string
    try {
      const raw = await getBytes(url, signal, offline(url))
      if (!raw)
        throw offline(url)(
          `HTTP 404, no mirab-guest is published for guest protocol ${GUEST_PROTOCOL}`,
        )
      const parsed = guestLatestSchema.safeParse(
        (() => {
          try {
            return JSON.parse(raw.toString('utf8'))
          } catch {
            return undefined
          }
        })(),
      )
      if (!parsed.success)
        throw new VmImageError(
          `${url} is malformed: it names no mirab-guest version`,
        )
      latest = parsed.data.version
    } catch (e) {
      if (installed && e instanceof VmImageError && !signal?.aborted)
        return keep(`could not check for a newer VM image (${e.message})`)
      throw e
    }
    const epoch = guestVersionEpoch(latest)!
    if (epoch < guestVersionEpoch(o.floor)!) {
      const why = `refusing latest mirab-guest ${latest}: it is older than this mirab's floor ${o.floor} (name a version to install an older one on purpose)`
      if (installed) return keep(why)
      throw new VmImageError(why)
    }
    if (recorded && epoch < guestVersionEpoch(recorded)!) {
      const why = `refusing to downgrade the VM image: latest is mirab-guest ${latest}, older than the installed ${recorded} (name that version to roll back on purpose)`
      if (installed) return keep(why)
      throw new VmImageError(why)
    }
    if (installed && latest === installed.version) return { kind: 'current' }
    version = latest
  }

  // The manifest and its signature; the signature is checked before a single
  // field of the manifest is read.
  const url = `${base}/${version}/manifest.json`
  const raw = await getBytes(url, signal, offline(url))
  if (!raw)
    throw offline(url)(`HTTP 404, mirab-guest ${version} is not published`)
  const sigText = await getBytes(`${url}.sig`, signal, offline(`${url}.sig`))
  if (!sigText)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: it has no signature (${url}.sig)`,
    )
  if (!(await verifyGuestSignature(raw, sigText.toString('utf8'), publicKey)))
    throw new VmImageError(
      `refusing the VM image manifest ${url}: its signature does not verify with this mirab's mirab-guest key (${keyFingerprint(publicKey)}); the manifest was changed, or signed by another key`,
    )
  const manifestSha = createHash('sha256').update(raw).digest('hex')
  let manifest: VmManifest
  try {
    manifest = guestManifestSchema.parse(JSON.parse(raw.toString('utf8')))
  } catch (e) {
    throw new VmImageError(
      `the VM image manifest ${url} is malformed: ${(e as Error).message}`,
    )
  }
  if (manifest.version !== version)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: it is for mirab-guest ${manifest.version}, not ${version}`,
    )
  const why = incompatibility(manifest, GUEST_PROTOCOL)
  if (why) {
    if (installed && !o.version)
      return keep(`this mirab can't run mirab-guest ${version}: ${why}`)
    throw new VmImageIncompatible(
      `refusing the VM image manifest ${url}: ${why}; update mirab${o.version ? '' : ', or name a mirab-guest version it can run'}`,
      version,
    )
  }
  if (!o.version) {
    const days = (Date.now() - Date.parse(manifest.published_at)) / 86_400_000
    if (days > GUEST_STALE_DAYS)
      log(
        `latest mirab-guest ${version} was published ${Math.floor(days)} days ago: it may be frozen (images are rebuilt daily)`,
      )
  }
  const files = manifest.platforms[platform] as
    Partial<Record<VmRole, VmFileEntry>> | undefined
  if (!files || requiredRoles(platform, bundled).some((r) => !files[r]))
    throw new VmImageError(
      `the VM image manifest ${url} has no complete ${platform} image`,
    )
  return { kind: 'manifest', version, url, manifest, manifestSha, files }
}

async function fetchAndInstall(
  o: DownloadOptions,
  paths: ReturnType<typeof vmImagePaths>,
  watchdog: ReturnType<typeof idle>,
): Promise<EnsureResult> {
  const { platform, publicKey, bundled, base, log } = o
  const r = await resolveGuest(o, watchdog.signal)
  if (r.kind === 'keep') {
    log(
      `${r.why}; keeping the installed mirab-guest ${installedGuestVersion(o.configDir)}`,
    )
    return 'installed'
  }
  if (r.kind === 'current') return 'installed'
  const { version, manifest, manifestSha, files } = r

  // The manifest lists a vz helper for a mirab that ships none (a checkout,
  // the npm library); a mirab that ships its own never downloads it.
  const roles = fetchedRoles(platform, bundled).filter((r) => files[r])
  if (bundled) log(`using the mirab-vz shipped with mirab: ${bundled}`)
  const stage = await mkdtemp(join(paths.dir, `${STAGE}${process.pid}-`))
  try {
    const total = roles.reduce((n, r) => n + files[r]!.size, 0)
    log(
      `downloading the VM image mirab-guest ${version} (${platform}, ${mb(total)}) into ${paths.dir}`,
    )
    let before = 0
    for (const role of roles) {
      const offset = before
      await downloadFile(
        `${base}/${version}/${files[role]!.file}`,
        files[role]!,
        join(stage, role),
        role,
        log,
        watchdog,
        (done) => {
          o.progress({
            role,
            done,
            total: files[role]!.size,
            imageDone: offset + done,
            imageTotal: total,
          })
        },
      )
      before += files[role]!.size
    }
    const record: ImageRecord = {
      source: 'release',
      name: 'mirab-guest',
      version,
      platform,
      protocol: manifest.protocol,
      min_mirab: manifest.min_mirab,
      commit: manifest.commit,
      manifest: manifestSha,
      key: keyFingerprint(publicKey),
      files: Object.fromEntries(roles.map((r) => [r, files[r]!.unpacked])),
    }
    // The record is written whole in the stage, then: the old record goes
    // first (a kill between renames leaves no record, so the next start
    // installs again), the files move in, and the record moves in last.
    const staged = join(stage, 'image.json')
    const fh = await open(staged, 'w', 0o644)
    try {
      await fh.writeFile(JSON.stringify(record, null, 2) + '\n')
      await fh.sync()
    } finally {
      await fh.close()
    }
    if (watchdog.signal.aborted) throw watchdog.signal.reason
    await rm(paths.record, { force: true })
    for (const role of roles) {
      await chmod(
        join(stage, role),
        role === 'vz' || role === 'agent' ? 0o755 : 0o644,
      )
      await rename(join(stage, role), paths[role])
    }
    await rename(staged, paths.record)
    await syncDir(paths.dir)
    log(`VM image mirab-guest ${version} verified and installed`)
    return 'downloaded'
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/** The renames reach the disk (not every platform can open a directory). */
async function syncDir(dir: string) {
  try {
    const fh = await open(dir, 'r')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
  } catch {}
}

const mb = (n: number) => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`

function hashing(onBytes?: (n: number) => void) {
  const hash = createHash('sha256')
  let bytes = 0
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length
      try {
        onBytes?.(bytes)
      } catch (e) {
        return done(e as Error)
      }
      hash.update(chunk)
      done(null, chunk)
    },
  })
  return { tap, digest: () => hash.digest('hex'), bytes: () => bytes }
}

async function downloadFile(
  url: string,
  want: VmFileEntry,
  to: string,
  role: VmRole,
  log: (line: string) => void,
  watchdog: ReturnType<typeof idle>,
  progress: (done: number) => void,
) {
  let res: Response
  try {
    res = await fetch(url, { signal: watchdog.signal })
  } catch (e) {
    throw new VmImageError(
      `could not fetch ${url}: ${(e as Error).message}; ${VM_IMAGE_FALLBACK_HINT}`,
    )
  }
  if (!res.ok || !res.body)
    throw new VmImageError(`could not fetch ${url}: HTTP ${res.status}`)
  const tooBig = (n: number) =>
    new VmImageError(
      `refusing ${url}: it is more than the manifest's ${want.size} bytes (${n})`,
    )
  // Refused before a byte is written when the server says so up front, and
  // at the first byte past the size otherwise: `done` never passes `total`.
  const length = Number(res.headers.get('content-length') ?? NaN)
  if (Number.isFinite(length) && length > want.size) {
    await res.body.cancel().catch(() => {})
    throw tooBig(length)
  }
  let shown = -1,
    told = -1
  const packed = hashing((n) => {
    watchdog.kick()
    if (n > want.size) throw tooBig(n)
    const percent = Math.floor((n / Math.max(want.size, 1)) * 100)
    if (percent > told || n === want.size) {
      told = percent
      progress(n)
    }
    const pct = Math.floor((n / Math.max(want.size, 1)) * 10) * 10
    if (pct > shown && want.size > 0) {
      shown = pct
      log(`  ${role}: ${mb(n)} / ${mb(want.size)} (${Math.min(pct, 100)}%)`)
    }
  })
  // Capped as it is written: a stream that unpacks to more than the manifest
  // says is refused at its first extra byte, before it can fill the disk.
  const unpacked = hashing((n) => {
    if (n > want.unpacked.size)
      throw new VmImageError(
        `refusing ${url}: it unpacks to more than the manifest's ${want.unpacked.size} bytes`,
      )
  })
  try {
    await pipeline(
      Readable.fromWeb(res.body as never),
      packed.tap,
      createGunzip(),
      unpacked.tap,
      createWriteStream(to, { mode: 0o600 }),
      { signal: watchdog.signal },
    )
  } catch (e) {
    if (e instanceof VmImageError) throw e
    throw new VmImageError(`${url}: ${(e as Error).message}`)
  }
  // On disk before the record that vouches for it (which compares sizes only).
  const fh = await open(to, 'r+')
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
  const got = packed.digest()
  if (got !== want.sha256 || packed.bytes() !== want.size)
    throw new VmImageError(
      `refusing ${url}: sha256 ${got} (${packed.bytes()} bytes) is not the manifest's ${want.sha256} (${want.size} bytes)`,
    )
  const gotUnpacked = unpacked.digest()
  if (
    gotUnpacked !== want.unpacked.sha256 ||
    unpacked.bytes() !== want.unpacked.size
  )
    throw new VmImageError(
      `refusing ${url}: unpacked sha256 ${gotUnpacked} is not the manifest's ${want.unpacked.sha256}`,
    )
}
