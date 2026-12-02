// The published microVM guest image: built by the release workflow for each
// VM platform, published next to mirab's own release, and fetched here on
// first VM use into <config dir>/vm/, so `mirab spawn --vm` works without
// building anything.
//
// Layout of one release on mirab-releases.addis.gg (R2 mirab-releases; directories are
// the release's full version with no "v", scripts/vm-release.ts writes vm/):
//   <release>/vm/manifest.json            VmManifest (sha256 of every file)
//   <release>/vm/<platform>/<name>.gz     one gzip per role
// Every file is checked against the manifest's sha256 (compressed and
// unpacked) before it replaces anything; the manifest itself must name this
// release and this CLI's guest protocol. At boot the guest agent handshake
// (session.ts checkGuestProtocol) checks the protocol once more.
//
// The manifest's own sha256 is pinned in a packaged mirab (lib/release.json
// `vm_manifest`, VM_MANIFEST_PINS), so whoever controls the bucket can't
// swap the image under a mirab whose archive was pinned. On macOS a packaged
// mirab carries its own mirab-vz (libexec/, bundledVz) and never downloads
// the manifest's.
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
import pkg from '../../package.json'
import { GUEST_PROTOCOL } from './session'

/** Where mirab's releases and guest images live. */
export const RELEASES = 'https://mirab-releases.addis.gg'
export const MIRAB_VERSION: string = pkg.version

/** The sha256 of each `<release>/vm/manifest.json` this copy of mirab
 *  accepts, by release: the canary's and the stable one its promotion writes
 *  (scripts/vm-release.ts `pins`). */
export type VmManifestPins = Readonly<Record<string, string>>

/** What a mirab's `lib/` says about how it was released. */
export interface ReleaseStamp {
  /** lib/release.json exists: this is a packaged mirab (scripts/package.sh). */
  packaged: boolean
  /** The release it was packaged as; undefined unpackaged or damaged. */
  release?: string
  /** `vm_manifest`: undefined for no pins (unpackaged, or a stamp written
   *  without a vm dir); `{}`, refusing every manifest, when the stamp is damaged. */
  pins?: VmManifestPins
  /** Why the stamp can't be trusted: it exists but can't be read or parsed. */
  damaged?: string
  /** `<lib>/../libexec/mirab-vz` when packaged and executable. */
  bundledVz?: string
}

const stampSchema = z.object({
  version: z.string().min(1),
  vm_manifest: z
    .record(z.string(), z.string().regex(/^[0-9a-f]{64}$/))
    .optional(),
})

/** Read `<lib>/release.json`, the stamp scripts/package.sh writes. Only a
 *  missing file means "not packaged" (a checkout, the npm library). A stamp
 *  that exists but is empty, cut short, unreadable or malformed fails
 *  closed: it pins nothing, so every VM manifest is refused, and says why. */
export function readStamp(lib: string | undefined): ReleaseStamp {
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
  return {
    packaged: true,
    release: parsed.version,
    pins: parsed.vm_manifest,
    bundledVz: executable(join(lib, '..', 'libexec', 'mirab-vz')),
  }
}

const damaged = (lib: string, why: string): ReleaseStamp => ({
  packaged: true,
  pins: {},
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

/** What the release stamped into lib/release.json (`vm_manifest`), so the
 *  archive Ava pins by sha256 also vouches for the VM manifest it fetches.
 *  Undefined for a build with no stamp (a checkout, the npm library, a local
 *  scripts/package.sh run): those trust the manifest as fetched. A damaged
 *  stamp pins nothing, so every manifest is refused (VM_STAMP_DAMAGED). */
export const VM_MANIFEST_PINS: VmManifestPins | undefined = STAMP.pins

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

/** The VM platforms a release publishes, and the file each role is built as. */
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

const hex = z.string().regex(/^[0-9a-f]{64}$/)
const size = z.number().int().nonnegative()
const entry = z.object({
  /** Relative to the manifest: `<platform>/<name>.gz`. */
  file: z
    .string()
    .regex(/^(linux-x64|darwin-x64|darwin-arm64)\/[A-Za-z0-9._-]+\.gz$/),
  sha256: hex,
  size,
  unpacked: z.object({ sha256: hex, size }),
})
export type VmFileEntry = z.infer<typeof entry>
export const vmManifestSchema = z.object({
  version: z.string(),
  protocol: z.number().int(),
  commit: z.string(),
  platforms: z.object({
    'linux-x64': z.object({ kernel: entry, rootfs: entry }).optional(),
    'darwin-x64': z
      .object({ kernel: entry, rootfs: entry, vz: entry })
      .optional(),
    'darwin-arm64': z
      .object({
        kernel: entry,
        rootfs: entry,
        vz: entry,
        agent: entry.optional(),
      })
      .optional(),
  }),
})
export type VmManifest = z.infer<typeof vmManifestSchema>

/** <config dir>/vm/image.json for a published image (`bun run vm:image` writes its own shape). */
const recordSchema = z.object({
  source: z.literal('release'),
  version: z.string(),
  platform: z.string(),
  protocol: z.number().int(),
  commit: z.string(),
  /** sha256 of the manifest it was installed from (none before pins). */
  manifest: hex.optional(),
  files: z.record(z.string(), z.object({ sha256: hex, size })),
})
type ImageRecord = z.infer<typeof recordSchema>

export class VmImageError extends Error {}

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
/** Roles a release may lack: releases before macOS guests have no agent,
 *  and their image still runs Linux VMs (`mirab image pull macos` says why it
 *  can't go on). */
const OPTIONAL_ROLES: VmRole[] = ['agent']
/** The roles fetched from the bucket: all but the vz helper when mirab ships
 *  its own. */
const fetchedRoles = (platform: VmPlatform, bundled: string | undefined) =>
  rolesOf(platform).filter((r) => !(r === 'vz' && bundled))
const requiredRoles = (platform: VmPlatform, bundled: string | undefined) =>
  fetchedRoles(platform, bundled).filter((r) => !OPTIONAL_ROLES.includes(r))

/** Where the pins and the bundled helper come from; tests name their own. */
export interface ReleaseTrust {
  /** Default: this copy's stamp (VM_MANIFEST_PINS); null: unpinned. */
  pins?: VmManifestPins | null
  /** Default: the mirab-vz shipped with mirab (bundledVz); null: none. */
  bundledVz?: string | null
}
const trustOf = (o: ReleaseTrust) => ({
  pins: o.pins === undefined ? VM_MANIFEST_PINS : (o.pins ?? undefined),
  bundled: o.bundledVz === undefined ? bundledVz() : (o.bundledVz ?? undefined),
})

/** The published image for this CLI version and platform is installed and intact (cheap: sizes).
 *  A pinned mirab also wants it installed from the manifest it pins. */
export function releaseImageInstalled(
  configDir: string,
  version = MIRAB_RELEASE,
  platform = vmPlatform(),
  trust: ReleaseTrust = {},
): boolean {
  const record = readRecord(configDir)
  if (!platform || !record || record === 'local') return false
  if (
    record.version !== version ||
    record.platform !== platform ||
    record.protocol !== GUEST_PROTOCOL
  )
    return false
  const { pins, bundled } = trustOf(trust)
  // A pinned mirab trusts only an image from the manifest it pins: none for
  // a release it has no pin for, and none from before pins (no `manifest`).
  if (pins && (!pins[version] || record.manifest !== pins[version]))
    return false
  const paths = vmImagePaths(configDir)
  return requiredRoles(platform, bundled).every((role) => {
    try {
      return statSync(paths[role]).size === record.files[role]?.size
    } catch {
      return false
    }
  })
}

/** `bun run vm:image` (or another hand build) owns <config dir>/vm: never overwrite it. */
export const localImageInstalled = (configDir: string) =>
  readRecord(configDir) === 'local'

export interface EnsureOptions extends ReleaseTrust {
  configDir: string
  version?: string
  /** Default: this machine's; null: a machine with no published image. */
  platform?: VmPlatform | null
  /** The release root (cli/ on the bucket); tests point it at a fake. */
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
 * Make sure <config dir>/vm holds the published guest image for this mirab
 * version and platform: nothing to do when it is already there (offline is
 * fine), otherwise download, verify and install it. Throws VmImageError with
 * the reason and the fallback when it cannot.
 *
 * Callers at the same time share one download: in this process through
 * `flights`, across processes through a lock file in <config dir>/vm, whose
 * holder downloads while the others wait and then find the image installed.
 */
export async function ensureVmImage(o: EnsureOptions): Promise<EnsureResult> {
  const version = o.version ?? MIRAB_RELEASE,
    platform = o.platform === undefined ? vmPlatform() : o.platform
  // A hand-built image is used wherever it is, published platform or not.
  if (localImageInstalled(o.configDir)) return 'local'
  if (!platform)
    throw new VmImageError(
      `no VM image is published for ${process.platform}-${process.arch} (published: ${Object.keys(VM_PLATFORMS).join(', ')})`,
    )
  const trust = trustOf(o)
  if (releaseImageInstalled(o.configDir, version, platform, o)) {
    await sweepStages(vmImagePaths(o.configDir).dir)
    return 'installed'
  }
  if (o.signal?.aborted) throw cancelled()

  const key = JSON.stringify([
    resolve(o.configDir),
    version,
    platform,
    trust.pins?.[version] ?? null,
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
          version,
          platform,
          ...trust,
          base: o.base ?? RELEASES,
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

async function download(
  o: {
    configDir: string
    version: string
    platform: VmPlatform
    pins: VmManifestPins | undefined
    bundled: string | undefined
    base: string
    idleMs: number
    log: (line: string) => void
    progress: (p: VmImageProgress) => void
  },
  signal: AbortSignal,
): Promise<EnsureResult> {
  const { version, platform } = o
  const paths = vmImagePaths(o.configDir)
  await mkdir(paths.dir, { recursive: true, mode: 0o700 })
  const lock = await takeLock(paths.dir, signal)
  try {
    // Another process may have installed it while this one waited.
    const trust = {
      pins: o.pins ?? null,
      bundledVz: o.bundled ?? null,
    }
    if (releaseImageInstalled(o.configDir, version, platform, trust))
      return 'installed'
    if (localImageInstalled(o.configDir)) return 'local'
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

async function fetchAndInstall(
  o: {
    version: string
    platform: VmPlatform
    pins: VmManifestPins | undefined
    bundled: string | undefined
    base: string
    log: (line: string) => void
    progress: (p: VmImageProgress) => void
  },
  paths: ReturnType<typeof vmImagePaths>,
  watchdog: ReturnType<typeof idle>,
): Promise<EnsureResult> {
  const { version, platform, pins, bundled, base, log } = o
  const url = `${base}/${version}/vm/manifest.json`
  const pin = pins?.[version]
  // A pinned mirab fetches no manifest it has no pin for.
  if (pins && !pin)
    throw new VmImageError(
      Object.keys(pins).length === 0 && VM_STAMP_DAMAGED
        ? `refusing the VM image for mirab ${version}: this mirab's release stamp is damaged (${VM_STAMP_DAMAGED}), so it pins no VM manifest; reinstall mirab`
        : `refusing the VM image for mirab ${version}: this mirab pins the VM manifest of ${Object.keys(pins).join(', ') || 'no release'} only`,
    )
  const offline = (why: string) =>
    new VmImageError(
      `could not fetch the VM image for mirab ${version} (${platform}) from ${url}: ${why}; ${VM_IMAGE_FALLBACK_HINT}`,
    )
  let res: Response
  try {
    res = await fetch(url, { signal: watchdog.signal })
  } catch (e) {
    throw offline((e as Error).message)
  }
  if (!res.ok)
    throw offline(
      res.status === 404
        ? `HTTP 404, no image was published for this version`
        : `HTTP ${res.status}`,
    )
  let raw: Buffer
  try {
    raw = Buffer.from(await res.arrayBuffer())
  } catch (e) {
    throw offline((e as Error).message)
  }
  const manifestSha = createHash('sha256').update(raw).digest('hex')
  if (pin) {
    if (manifestSha !== pin)
      throw new VmImageError(
        `refusing the VM image manifest ${url}: its sha256 ${manifestSha} is not the one this mirab release pins (${pin}); the bucket does not hold the image this mirab was released with`,
      )
  } else
    log(
      `the VM image manifest for mirab ${version} is not pinned (this mirab is not a packaged release): trusting ${url} as fetched`,
    )
  let manifest: VmManifest
  try {
    manifest = vmManifestSchema.parse(JSON.parse(raw.toString('utf8')))
  } catch (e) {
    throw new VmImageError(
      `the VM image manifest ${url} is malformed: ${(e as Error).message}`,
    )
  }
  if (manifest.version !== version)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: it is for mirab ${manifest.version}, this is mirab ${version}`,
    )
  if (manifest.protocol !== GUEST_PROTOCOL)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: its guest agent speaks protocol ${manifest.protocol}, this mirab speaks ${GUEST_PROTOCOL}`,
    )
  const files = manifest.platforms[platform] as
    Partial<Record<VmRole, VmFileEntry>> | undefined
  if (!files || requiredRoles(platform, bundled).some((r) => !files[r]))
    throw new VmImageError(
      `the VM image manifest ${url} has no complete ${platform} image`,
    )

  // The manifest may list a vz helper for older clients; a mirab that ships
  // its own never downloads it.
  const roles = fetchedRoles(platform, bundled).filter((r) => files[r])
  if (bundled) log(`using the mirab-vz shipped with mirab: ${bundled}`)
  const stage = await mkdtemp(join(paths.dir, `${STAGE}${process.pid}-`))
  try {
    const total = roles.reduce((n, r) => n + files[r]!.size, 0)
    log(
      `downloading the VM image for mirab ${version} (${platform}, ${mb(total)}) into ${paths.dir}`,
    )
    let before = 0
    for (const role of roles) {
      const offset = before
      await downloadFile(
        `${base}/${version}/vm/${files[role]!.file}`,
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
      version,
      platform,
      protocol: manifest.protocol,
      commit: manifest.commit,
      manifest: manifestSha,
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
    log(`VM image for mirab ${version} verified and installed`)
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
  const unpacked = hashing()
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
