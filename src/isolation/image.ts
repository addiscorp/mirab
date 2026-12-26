// The published microVM guest image, mirab-guest: a rolling release built by
// guest.yml for each VM platform (src/isolation/guest-image.ts has its
// versions, layout and signature), fetched here on first VM use into
// <config dir>/vm/, so `mirab spawn --vm` works without building anything.
//
// A version is a base (kernel, rootfs) plus one read-only layer per tool
// (APS 29 §1-2). In <config dir>/vm:
//   store/<sha256>/<name>   every installed file, under the sha256 of its
//                           unpacked bytes: written once (renamed in after it
//                           verified), never changed, shared by every version
//                           that names it
//   guest.json              the record: the one pointer. It names the version
//                           and the store file of each role and layer.
//   image.json              a mirab from before the layers (guest protocol 2)
//                           keeps its own record here, with its files flat in
//                           vm/ (vmlinux, rootfs.ext4). This mirab reads it
//                           (that image still boots) and never writes it, so
//                           the two share a config dir: each installs and
//                           updates its own image.
// Installing a version downloads only the files the store lacks, then replaces
// guest.json with one rename. Nothing a VM is using is ever written: a VM
// reads guest.json once when it starts (vmImagePaths), boots a clone of the
// rootfs and attaches the layers read-only, and the files the record before
// this one named stay until the install after next. So an update never
// touches a running VM, and a task can start while one installs.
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
  createReadStream,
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
  rmdir,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { PassThrough, Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { z } from 'zod'
import pkg from '../../package.json'
import {
  GUEST_FLOOR,
  GUEST_PUBLIC_KEYS,
  GUEST_SIGNATURES,
  GUEST_STALE_DAYS,
  guestLatestSchema,
  guestManifestHeaderSchema,
  guestManifestSchema,
  guestVersionEpoch,
  guestVersionSchema,
  incompatibility,
  guestKeyFingerprints,
  guestKeysId,
  layerClosure,
  newerGuestVersion,
  protocolLatestPath,
  verifyGuestSignatures,
  type GuestFileEntry,
  type GuestPublicKeys,
  type GuestLayerEntry,
  type GuestManifest,
} from './guest-image'
import { GUEST_PROTOCOL, LEGACY_GUEST_PROTOCOL } from './session'

/** Where mirab's releases live. */
export const RELEASES = 'https://mirab-releases.addisresearch.com'
/** Where mirab-guest lives: the same bucket, its own prefix (APS 12). */
export const GUEST_RELEASES = `${RELEASES}/mirab-guest`
export const MIRAB_VERSION: string = pkg.version

/** What a mirab's `lib/` says about how it was released. */
export interface ReleaseStamp {
  /** lib/release.json exists: this is a packaged mirab (scripts/package.sh). */
  packaged: boolean
  /** The release it was packaged as; undefined unpackaged or damaged. */
  release?: string
  /** `guest_keys`: the sha256 of each mirab-guest public key it was
   *  packaged with (GUEST_PUBLIC_KEYS', or the stamp is damaged). */
  guestKeys?: { lms: string; mldsa87: string }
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
  /** sha256 of each mirab-guest public key (scripts/package.sh). */
  guest_keys: z
    .object({
      lms: z.string().regex(/^[0-9a-f]{64}$/),
      mldsa87: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .strict()
    .optional(),
  /** The Ed25519 key's fingerprint, from before the post-quantum keys: a
   *  stamp naming it is not this source's (readStamp). */
  guest_key: z.unknown().optional(),
  /** The verified `latest` when it was packaged: no older image is taken
   *  from a pointer. */
  guest_floor: guestVersionSchema.optional(),
})

/** Read `<lib>/release.json`, the stamp scripts/package.sh writes. Only a
 *  missing file means "not packaged" (a checkout, the npm library). A stamp
 *  that exists but is empty, cut short, unreadable or malformed, or that
 *  names other guest keys than this source's, fails closed: every VM image
 *  is refused, and it says why. */
export function readStamp(
  lib: string | undefined,
  publicKeys: GuestPublicKeys = GUEST_PUBLIC_KEYS,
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
  if (parsed.guest_key !== undefined)
    return damaged(
      lib,
      `${path} names an Ed25519 guest key (guest_key); this mirab verifies post-quantum keys only`,
    )
  const keys = guestKeyFingerprints(publicKeys)
  if (
    parsed.guest_keys &&
    (parsed.guest_keys.lms !== keys.lms ||
      parsed.guest_keys.mldsa87 !== keys.mldsa87)
  )
    return damaged(
      lib,
      `${path} names guest keys lms ${parsed.guest_keys.lms} and mldsa87 ${parsed.guest_keys.mldsa87}, but this mirab's source holds lms ${keys.lms} and mldsa87 ${keys.mldsa87}`,
    )
  return {
    packaged: true,
    release: parsed.version,
    ...(parsed.guest_keys ? { guestKeys: parsed.guest_keys } : {}),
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

/** The guest keys this copy's stamp names (lib/release.json `guest_keys`):
 *  GUEST_PUBLIC_KEYS' fingerprints in a packaged mirab, undefined elsewhere. */
export const GUEST_KEYS_STAMPED: { lms: string; mldsa87: string } | undefined =
  STAMP.guestKeys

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

/** A tool layer to attach to a VM: a read-only image for /opt/tools/<name>. */
export interface VmLayer {
  name: string
  path: string
}

/** What a hand build (`bun run vm:image`) and an image installed before the
 *  layers call each role's file, in <config dir>/vm. */
const FLAT = {
  kernel: 'vmlinux',
  rootfs: 'rootfs.ext4',
  vz: 'mirab-vz',
  agent: 'mirab-guest-agent-macos',
} as const
const STORE = 'store'
/** The layered image's record, and the one a protocol-2 mirab keeps. */
const RECORD = 'guest.json'
const LEGACY_RECORD = 'image.json'

/** Where the guest kernel, rootfs, tool layers, (macOS) vz helper and macOS
 *  guest agent are right now, published or built by `bun run vm:image`; `vm`
 *  uses them when isolation.json names no other files. Read once per VM
 *  start: it is the record (guest.json) as it stands, and an install that
 *  finishes afterwards changes none of these files. */
export function vmImagePaths(configDir: string) {
  const dir = join(configDir, 'vm')
  const record = readRecord(configDir)
  const release = record?.source === 'release' ? record : undefined
  const at = (role: VmRole) =>
    join(dir, release?.files[role]?.path ?? FLAT[role])
  return {
    dir,
    kernel: at('kernel'),
    rootfs: at('rootfs'),
    vz: at('vz'),
    /** The guest agent macOS guests run (mirab image pull macos installs it). */
    agent: at('agent'),
    /** The installed tool layers, each attached to a VM read-only. */
    layers: (release
      ? release.layers
          .filter((l) => present(dir, l))
          .map((l) => ({ name: l.name, path: join(dir, l.path) }))
      : (record?.layers ?? [])) as VmLayer[],
    /** The record in force: guest.json for a layered image, image.json for
     *  a hand build or an image from before the layers. */
    record: join(dir, release?.layout === 2 ? RECORD : LEGACY_RECORD),
  }
}

/** A path isolation.json names with one of mirab's own flat names in this
 *  config dir (`vm/vmlinux`, `vm/rootfs.ext4`, …) means that file of the
 *  installed image, wherever it is now: its path today. Any other path is
 *  itself. So a `vm` block written when images were flat keeps booting the
 *  installed image, whole, and never a file an update is about to remove. */
export function installedVmPath(
  configDir: string,
  path: string,
  /** The installed image as the caller already read it (one record). */
  image: Pick<ReturnType<typeof vmImagePaths>, VmRole> = vmImagePaths(
    configDir,
  ),
): string {
  const dir = resolve(configDir, 'vm'),
    p = resolve(path)
  const role = (Object.keys(FLAT) as VmRole[]).find(
    (r) => p === join(dir, FLAT[r]),
  )
  return role ? image[role] : path
}

/** `path` is a file in some config dir's store (`…/vm/store/<sha256>/…`). */
export const storePath = (path: string) =>
  /\/vm\/store\/[0-9a-f]{64}\/[^/]+$/.test(resolve(path))

/** The tool layers that go with a rootfs, however it was named: when the
 *  path is the rootfs of an image mirab installed or built (in whichever
 *  config dir's vm/ it lives), that image's layers. Undefined for a rootfs
 *  of the owner's own. */
export function layersOfRootfs(rootfs: string): VmLayer[] | undefined {
  const p = resolve(rootfs)
  // <config dir>/vm/rootfs.ext4, or <config dir>/vm/store/<sha256>/rootfs.ext4.
  for (const vm of [dirname(p), dirname(dirname(dirname(p)))]) {
    if (basename(vm) !== 'vm' || !readRecord(dirname(vm))) continue
    const image = vmImagePaths(dirname(vm))
    if (image.rootfs === p) return image.layers
  }
  return undefined
}

/** `path` is one mirab manages in <config dir>/vm (a hand build's file, or
 *  one in the store), not a kernel or rootfs of the owner's own. */
export function managedVmPath(configDir: string, path: string): boolean {
  const dir = resolve(configDir, 'vm'),
    p = resolve(path)
  return (
    (Object.values(FLAT) as string[]).some((n) => p === join(dir, n)) ||
    p.startsWith(join(dir, STORE) + '/')
  )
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

/** One installed file: its unpacked bytes, and where they are in
 *  <config dir>/vm (a store file; a flat name for an image from before). */
const fileRef = z.object({
  sha256: hex,
  size,
  path: z.string().regex(/^(store\/[0-9a-f]{64}\/)?[A-Za-z0-9._-]+$/),
  /** Its size as downloaded, for `image_info`. */
  packed: size,
})
type FileRef = z.infer<typeof fileRef>

/** <config dir>/vm/image.json for a published image (`bun run vm:image` writes
 *  its own shape). A record from before mirab-guest (a mirab release's own
 *  image) doesn't parse, so that image counts as not installed. */
const recordSchema = z.object({
  source: z.literal('release'),
  name: z.literal('mirab-guest'),
  /** 2: files in the store, layers. 1 (read from a record without the
   *  field): the one-rootfs image from before, its files flat in vm/. */
  layout: z.literal(2),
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
  files: z.record(z.string(), fileRef),
  /** Every layer of the version for this platform, in its order. One is
   *  installed when its store file is there. */
  layers: z.array(
    fileRef.extend({
      name: z.string(),
      version: z.string(),
      requires: z.array(z.string()),
    }),
  ),
  /** The files the record before this one named (paths in vm/): they stay
   *  for a VM that read that record and is still starting, and go with the
   *  install after this one. */
  previous: z.array(z.string()),
  /** sha256 of the image.json this image replaced for this mirab (an image
   *  from before the layers). Its flat files and that record go with the
   *  next version installed, unless image.json changed since: then a
   *  protocol-2 mirab is using the dir, and they are its own. */
  legacy: hex.optional(),
})
type ImageRecord = Omit<z.infer<typeof recordSchema>, 'layout'> & {
  layout: 1 | 2
}
type LayerRef = ImageRecord['layers'][number]

/** The record mirab wrote before the layers (#121): one rootfs holding every
 *  tool, its files flat in vm/. Still booted (LEGACY_GUEST_PROTOCOL). */
const legacyRecordSchema = recordSchema
  .omit({ layout: true, files: true, layers: true, previous: true })
  .extend({ files: z.record(z.string(), z.object({ sha256: hex, size })) })

/** A hand-built image: its own record, with the layers it built. */
interface LocalRecord {
  source: 'local'
  layers: VmLayer[]
}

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
 *  next `prepare` or VM start installs it again. Only valid JSON in
 *  image.json that isn't a release record is a hand-built image (`bun run
 *  vm:image`). */
function readRecord(configDir: string): ImageRecord | LocalRecord | undefined {
  const read = (name: string): unknown => {
    try {
      const raw = JSON.parse(readFileSync(join(configDir, 'vm', name), 'utf8'))
      return raw && typeof raw === 'object' && !Array.isArray(raw)
        ? raw
        : undefined
    } catch {
      return undefined
    }
  }
  // image.json: a hand build (never overwritten, and it wins), or the image
  // a mirab from before the layers installed.
  const old = read(LEGACY_RECORD)
  if (old && (old as { source?: unknown }).source !== 'release') {
    const layers = z
      .array(z.object({ name: z.string(), path: z.string() }))
      .safeParse((old as { layers?: unknown }).layers)
    return { source: 'local', layers: layers.success ? layers.data : [] }
  }
  // guest.json: the layered image this mirab installs.
  const parsed = recordSchema.safeParse(read(RECORD))
  if (parsed.success) return parsed.data
  const legacy = legacyRecordSchema.safeParse(old)
  if (!legacy.success) return undefined
  return {
    ...legacy.data,
    layout: 1,
    files: Object.fromEntries(
      Object.entries(legacy.data.files).flatMap(([role, f]) =>
        role in FLAT
          ? [[role, { ...f, path: FLAT[role as VmRole], packed: 0 }]]
          : [],
      ),
    ),
    layers: [],
    previous: [],
  }
}

/** The file a record names is there (cheap: its size). */
const present = (dir: string, f: FileRef) => {
  try {
    return statSync(join(dir, f.path)).size === f.size
  } catch {
    return false
  }
}

/** Which tool layers a caller needs installed: `all` of the version's, these
 *  programs' (each with the layers it requires), or whatever is there. */
type Need = 'all' | readonly string[] | undefined

/** The record's installed layers cover `need`. An image from before the
 *  layers holds every tool in its rootfs. */
function layersCover(dir: string, record: ImageRecord, need: Need): boolean {
  if (record.layout === 1 || need === undefined) return true
  const wanted =
    need === 'all' ? record.layers : layerClosure(record.layers, need)
  return wanted.every((l) => present(dir, l))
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
  /** The mirab-guest public keys. Default: GUEST_PUBLIC_KEYS. */
  publicKeys?: GuestPublicKeys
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
  publicKeys: o.publicKeys ?? GUEST_PUBLIC_KEYS,
  bundled: o.bundledVz === undefined ? bundledVz() : (o.bundledVz ?? undefined),
  damaged:
    o.stampDamaged === undefined
      ? VM_STAMP_DAMAGED
      : (o.stampDamaged ?? undefined),
})

/** The installed published image, when this mirab can run it and its base
 *  files are all there (cheap: sizes); `version` asks for that one only, and
 *  `need` for those tool layers too. */
function installedImage(
  configDir: string,
  platform: VmPlatform | undefined,
  trust: Pick<ReturnType<typeof trustOf>, 'publicKeys' | 'bundled' | 'damaged'>,
  version?: string,
  need?: Need,
): ImageRecord | undefined {
  const record = readRecord(configDir)
  if (!platform || !record || record.source === 'local') return undefined
  // A damaged stamp trusts no image, installed or not.
  if (trust.damaged) return undefined
  if (record.platform !== platform) return undefined
  if (record.key !== guestKeysId(trust.publicKeys)) return undefined
  if (version && record.version !== version) return undefined
  // A layered image speaks this mirab's protocol; the one-rootfs image from
  // before speaks the one before, and still boots.
  if (
    incompatibility(
      record,
      record.layout === 1 ? LEGACY_GUEST_PROTOCOL : GUEST_PROTOCOL,
    )
  )
    return undefined
  const dir = join(configDir, 'vm')
  const intact = requiredRoles(platform, trust.bundled).every((role) => {
    const f = record.files[role]
    return !!f && present(dir, f)
  })
  return intact && layersCover(dir, record, need) ? record : undefined
}

/** The mirab-guest version installed in <config dir>/vm, if any. */
export function installedGuestVersion(configDir: string): string | undefined {
  const record = readRecord(configDir)
  return record?.source === 'release' ? record.version : undefined
}

/** A published image this mirab can run is installed and intact (cheap:
 *  sizes); `version` asks for that mirab-guest version only, `programs` for
 *  those tools' layers too. */
export function releaseImageInstalled(
  configDir: string,
  platform = vmPlatform(),
  o: { version?: string; programs?: readonly string[] } & ReleaseTrust = {},
): boolean {
  return !!installedImage(
    configDir,
    platform,
    trustOf(o),
    o.version,
    o.programs,
  )
}

/** One file of an image, for `image_info`: a base file or a tool layer. */
export interface GuestImageFile {
  /** `kernel`, `rootfs`, `vz`, `agent`, or a layer's name (`codex`). */
  name: string
  kind: 'base' | 'layer'
  /** A layer's tool version, and the layers it needs beside it. */
  version?: string
  requires?: string[]
  /** `prepare` (with the same `programs`) would have it installed. */
  wanted: boolean
  /** It is in the store already: nothing to download for it. */
  installed: boolean
  /** Its size as downloaded, and on disk. */
  size: number
  diskBytes: number
  /** What `prepare` would download for it: `size`, or 0 when it is
   *  installed or not wanted. */
  downloadBytes: number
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
  /** Compressed bytes `prepare` would download (only the files this machine
   *  lacks), and bytes on disk of everything it would have installed, for
   *  this machine's platform (without a mirab-vz this copy ships itself). */
  downloadBytes: number
  diskBytes: number
  /** The base files and every layer of the version, each with its share. */
  files: GuestImageFile[]
  /** The version installed now, if any; `current`: it is this one, with
   *  nothing left to download. */
  installed?: string
  current: boolean
}

/** Resolve the version `prepare` would install and read its signed manifest
 *  (no image file is fetched). `programs`: as `prepare` takes it. Throws
 *  VmImageError as `prepare` would. */
export async function guestImageInfo(
  o: {
    configDir: string
    version?: string
    programs?: readonly string[]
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
  const dir = join(o.configDir, 'vm')
  const need: Need = o.programs ?? 'all'
  const logs: string[] = []
  let r: Resolution
  try {
    r = await resolveGuest(
      {
        configDir: o.configDir,
        version: o.version,
        need,
        platform,
        ...trust,
        base: o.base ?? GUEST_RELEASES,
        log: (l) => logs.push(l),
      },
      AbortSignal.timeout(60_000),
    )
  } catch (e) {
    if (!(e instanceof VmImageIncompatible)) throw e
    return {
      version: e.version,
      compatible: false,
      detail: e.message,
      downloadBytes: 0,
      diskBytes: 0,
      files: [],
      ...(installed ? { installed } : {}),
      current: false,
    }
  }
  if (r.kind !== 'manifest') {
    // prepare would keep the installed image (or it is already the one):
    // nothing to download, described from its record, offline.
    const record = readRecord(o.configDir)
    if (!record || record.source === 'local')
      throw new VmImageError('no installed mirab-guest to describe')
    const files: GuestImageFile[] = [
      ...Object.entries(record.files).map(([name, f]) => ({
        name,
        kind: 'base' as const,
        wanted: true,
        installed: true,
        size: f.packed,
        diskBytes: f.size,
        downloadBytes: 0,
      })),
      ...record.layers.map((l) => ({
        name: l.name,
        kind: 'layer' as const,
        version: l.version,
        requires: l.requires,
        wanted: present(dir, l),
        installed: present(dir, l),
        size: l.packed,
        diskBytes: l.size,
        downloadBytes: 0,
      })),
    ]
    return {
      version: record.version,
      compatible: true,
      ...(r.kind === 'keep' ? { detail: r.why } : {}),
      downloadBytes: 0,
      diskBytes: files.reduce((n, f) => n + (f.installed ? f.diskBytes : 0), 0),
      files,
      installed: record.version,
      current: true,
    }
  }
  const plan = planInstall(o.configDir, platform, trust, r, need)
  const describe = (
    t: Target,
    wanted: boolean,
    l?: GuestLayerEntry,
  ): GuestImageFile => {
    const have = present(dir, refOf(t.entry))
    return {
      name: t.name,
      kind: l ? 'layer' : 'base',
      ...(l ? { version: l.version, requires: l.requires } : {}),
      wanted,
      installed: have,
      size: t.entry.size,
      diskBytes: t.entry.unpacked.size,
      downloadBytes: wanted && !have ? t.entry.size : 0,
    }
  }
  const files = [
    ...plan.base.map((t) => describe(t, true)),
    ...r.layers.map((l) =>
      describe(
        { name: l.name, entry: l },
        plan.layers.some((t) => t.name === l.name),
        l,
      ),
    ),
  ]
  const downloadBytes = files.reduce((n, f) => n + f.downloadBytes, 0)
  return {
    version: r.version,
    compatible: true,
    downloadBytes,
    diskBytes: files.reduce((n, f) => n + (f.wanted ? f.diskBytes : 0), 0),
    files,
    ...(installed ? { installed } : {}),
    current: installed === r.version && downloadBytes === 0,
  }
}

/** `bun run vm:image` (or another hand build) owns <config dir>/vm: never overwrite it. */
export const localImageInstalled = (configDir: string) =>
  readRecord(configDir)?.source === 'local'

export interface EnsureOptions extends ReleaseTrust {
  configDir: string
  /** A mirab-guest version to use (`v2026-12-02-1796225574`), installed even
   *  when older than the one in place (a rollback). Default: `latest`. */
  version?: string
  /** Look for a newer `latest` even with a usable image installed (`prepare`
   *  does; a VM start doesn't, and runs offline). */
  update?: boolean
  /** The tools whose layers must be installed (`codex`), each with the
   *  layers it requires; a name that is no layer of the image is ignored.
   *  Layers already installed stay, and move to the new version with the
   *  rest. Default: every layer when something is downloaded (`prepare`, or
   *  the first VM start), and whatever is installed otherwise. */
  programs?: readonly string[]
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
  /** The file: `kernel`, `rootfs`, `vz`, `agent`, or a layer's name. */
  role: string
  done: number
  total: number
  /** Over every file being downloaded (files already installed aren't). */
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
 * nothing to do when one is installed (offline is fine) unless `update`, a
 * `version` other than the installed one, or `programs` whose layers aren't
 * installed ask for more; otherwise resolve the version, verify its signed
 * manifest, download and verify the files the store lacks, and switch to it.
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
  // `prepare` wants every layer unless it names some; a VM start takes the
  // image as it is unless its program's layer is missing.
  const need: Need = o.programs ?? (o.update ? 'all' : undefined)
  const installed = installedImage(
    o.configDir,
    platform,
    trust,
    o.version,
    need,
  )
  // A VM start takes the installed image as it is, by its files' sizes.
  // `prepare` goes on: it reads every file again (verifyStore).
  if (installed && !o.update) {
    await sweepStages(join(o.configDir, 'vm'))
    return 'installed'
  }
  if (o.signal?.aborted) throw cancelled()

  const key = JSON.stringify([
    resolve(o.configDir),
    o.version ?? 'latest',
    platform,
    guestKeysId(trust.publicKeys),
    trust.bundled ?? null,
    need === undefined || need === 'all' ? (need ?? null) : [...need].sort(),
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
          need,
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
  need: Need
  platform: VmPlatform
  publicKeys: GuestPublicKeys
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
  const dir = join(o.configDir, 'vm')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const lock = await takeLock(dir, signal)
  try {
    // Another process may have installed it while this one waited.
    if (localImageInstalled(o.configDir)) return 'local'
    const trust = {
      publicKeys: o.publicKeys,
      bundled: o.bundled,
      damaged: o.damaged,
    }
    // prepare: every installed file is read again and checked; a damaged
    // layer is fetched again whatever `programs` says.
    const damaged = o.update ? await verifyStore(o.configDir, o.log) : []
    if (damaged.length > 0 && o.need !== 'all')
      o = { ...o, need: [...(o.need ?? []), ...damaged] }
    const now = installedImage(
      o.configDir,
      o.platform,
      trust,
      o.version,
      o.need,
    )
    if (now && (o.version || !o.update)) return 'installed'
    await sweepStages(dir)
    // A VM start that only lacks a layer adds it to the version installed:
    // it never moves to a newer one (that is `prepare`'s to do).
    const base = o.update
      ? undefined
      : installedImage(o.configDir, o.platform, trust, o.version)
    const version =
      o.version ?? (base && base.layout === 2 ? base.version : undefined)

    // Every fetch and every body stops on `signal`, or when no byte has come
    // for idleMs.
    // Every chunk also tells other processes this holder is alive, however
    // slow the link (`touch` limits itself to once every 10 s).
    const watchdog = idle(o.idleMs, signal, lock.touch)
    try {
      return await fetchAndInstall({ ...o, version }, dir, watchdog)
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
  need: Need
  platform: VmPlatform
  publicKeys: GuestPublicKeys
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
      /** Every tool layer of the version for this platform. */
      layers: GuestLayerEntry[]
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
  const { platform, publicKeys, bundled, base, log } = o
  if (o.damaged)
    throw new VmImageError(
      `refusing every VM image: this mirab's release stamp is damaged (${o.damaged}); reinstall mirab`,
    )
  const installed = installedImage(o.configDir, platform, {
    publicKeys,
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
    // Already the one, with every layer asked for: nothing more to read.
    if (
      installed &&
      latest === installed.version &&
      layersCover(join(o.configDir, 'vm'), installed, o.need)
    )
      return { kind: 'current' }
    version = latest
  }

  // The manifest and both its signatures, LMS and ML-DSA-87; both are
  // checked before a single field of the manifest is read.
  const url = `${base}/${version}/manifest.json`
  const raw = await getBytes(url, signal, offline(url))
  if (!raw)
    throw offline(url)(`HTTP 404, mirab-guest ${version} is not published`)
  const signatures: Partial<Record<keyof typeof GUEST_SIGNATURES, string>> = {}
  for (const [kind, name] of Object.entries(GUEST_SIGNATURES)) {
    const sigUrl = `${base}/${version}/${name}`
    const text = await getBytes(sigUrl, signal, offline(sigUrl))
    if (text)
      signatures[kind as keyof typeof GUEST_SIGNATURES] = text.toString('utf8')
  }
  const refused = verifyGuestSignatures(raw, signatures, publicKeys)
  if (refused)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: ${refused}; the manifest was changed, or not signed with this mirab's mirab-guest keys`,
    )
  const manifestSha = createHash('sha256').update(raw).digest('hex')
  const malformed = (e: unknown) =>
    new VmImageError(
      `the VM image manifest ${url} is malformed: ${(e as Error).message}`,
    )
  // What it says about itself first: an image for another protocol (its
  // files laid out another way) is refused for that, not as malformed.
  let header: z.infer<typeof guestManifestHeaderSchema>
  try {
    header = guestManifestHeaderSchema.parse(JSON.parse(raw.toString('utf8')))
  } catch (e) {
    throw malformed(e)
  }
  if (header.version !== version)
    throw new VmImageError(
      `refusing the VM image manifest ${url}: it is for mirab-guest ${header.version}, not ${version}`,
    )
  const why = incompatibility(header, GUEST_PROTOCOL)
  if (why) {
    if (installed && !o.version)
      return keep(`this mirab can't run mirab-guest ${version}: ${why}`)
    throw new VmImageIncompatible(
      `refusing the VM image manifest ${url}: ${why}; update mirab${o.version ? '' : ', or name a mirab-guest version it can run'}`,
      version,
    )
  }
  let manifest: VmManifest
  try {
    manifest = guestManifestSchema.parse(JSON.parse(raw.toString('utf8')))
  } catch (e) {
    throw malformed(e)
  }
  if (!o.version) {
    const days = (Date.now() - Date.parse(manifest.published_at)) / 86_400_000
    if (days > GUEST_STALE_DAYS)
      log(
        `latest mirab-guest ${version} was published ${Math.floor(days)} days ago: it may be frozen (images are rebuilt daily)`,
      )
  }
  const image = manifest.platforms[platform] as
    | (Partial<Record<VmRole, VmFileEntry>> & { layers: GuestLayerEntry[] })
    | undefined
  if (!image || requiredRoles(platform, bundled).some((r) => !image[r]))
    throw new VmImageError(
      `the VM image manifest ${url} has no complete ${platform} image`,
    )
  const { layers, ...files } = image
  return {
    kind: 'manifest',
    version,
    url,
    manifest,
    manifestSha,
    files,
    layers,
  }
}

/** One file to have installed: a role's, or a layer's (by its name). */
interface Target {
  name: string
  entry: VmFileEntry
}

/** A manifest names its files `blobs/<sha256>/<name>[.gz]`: `<name>`. */
const storeName = (e: VmFileEntry) => basename(e.file).replace(/\.gz$/, '')

/** Where an entry's unpacked bytes live in <config dir>/vm, as a record
 *  names them: the store, under their sha256. */
const refOf = (e: VmFileEntry): FileRef => ({
  sha256: e.unpacked.sha256,
  size: e.unpacked.size,
  path: `${STORE}/${e.unpacked.sha256}/${storeName(e)}`,
  packed: e.size,
})

/**
 * What installing a resolved version means here: its base files, and the
 * layers to have. Those are every layer (`all`, or nothing installed and
 * nothing asked), or the ones `need` names, each with the layers it requires;
 * and always the layers installed now, which move to this version with the
 * rest (an update never takes a tool away).
 */
function planInstall(
  configDir: string,
  platform: VmPlatform,
  trust: Pick<ReturnType<typeof trustOf>, 'publicKeys' | 'bundled' | 'damaged'>,
  r: Extract<Resolution, { kind: 'manifest' }>,
  need: Need,
): { base: Target[]; layers: Target[]; record?: ImageRecord } {
  const dir = join(configDir, 'vm')
  // The manifest lists a vz helper for a mirab that ships none (a checkout,
  // the npm library); a mirab that ships its own never downloads it.
  const base = fetchedRoles(platform, trust.bundled)
    .filter((role) => r.files[role])
    .map((role) => ({ name: role as string, entry: r.files[role]! }))
  const record = readRecord(configDir)
  const before =
    record?.source === 'release' &&
    record.platform === platform &&
    record.key === guestKeysId(trust.publicKeys)
      ? record
      : undefined
  let names: string[]
  if (need === 'all' || need === undefined || before?.layout === 1)
    names = r.layers.map((l) => l.name)
  else
    names = [
      ...need,
      ...(before?.layers ?? [])
        .filter((l) => present(dir, l))
        .map((l) => l.name),
    ]
  return {
    base,
    layers: layerClosure(r.layers, names).map((l) => ({
      name: l.name,
      entry: l,
    })),
    record: before,
  }
}

async function fetchAndInstall(
  o: DownloadOptions,
  dir: string,
  watchdog: ReturnType<typeof idle>,
): Promise<EnsureResult> {
  const { platform, publicKeys, bundled, base, log } = o
  const r = await resolveGuest(o, watchdog.signal)
  if (r.kind === 'keep') {
    log(
      `${r.why}; keeping the installed mirab-guest ${installedGuestVersion(o.configDir)}`,
    )
    return 'installed'
  }
  if (r.kind === 'current') return 'installed'
  const { version, manifest, manifestSha } = r
  const plan = planInstall(
    o.configDir,
    platform,
    { publicKeys, bundled, damaged: o.damaged },
    r,
    o.need,
  )
  if (bundled) log(`using the mirab-vz shipped with mirab: ${bundled}`)
  const targets = [...plan.base, ...plan.layers]
  // Only what the store lacks is downloaded: a file is kept by the sha256 of
  // its bytes, whichever version first brought it.
  const missing = targets.filter((t) => !present(dir, refOf(t.entry)))
  const stage = await mkdtemp(join(dir, `${STAGE}${process.pid}-`))
  try {
    const total = missing.reduce((n, t) => n + t.entry.size, 0)
    const kept = targets.length - missing.length
    log(
      missing.length === 0
        ? `mirab-guest ${version} (${platform}): every file is already installed`
        : `downloading the VM image mirab-guest ${version} (${platform}): ${missing.map((t) => t.name).join(', ')} (${mb(total)})${kept ? `; ${kept} file${kept === 1 ? '' : 's'} already installed` : ''}, into ${dir}`,
    )
    let before = 0
    for (const [i, t] of missing.entries()) {
      const offset = before
      await downloadFile(
        `${base}/${t.entry.file}`,
        t.entry,
        join(stage, String(i)),
        t.name,
        log,
        watchdog,
        (done) => {
          o.progress({
            role: t.name,
            done,
            total: t.entry.size,
            imageDone: offset + done,
            imageTotal: total,
          })
        },
      )
      before += t.entry.size
    }
    const was = plan.record
    const same = was?.layout === 2 && was.version === version
    // A version is immutable: the one installed and the one published under
    // its name are the same signed manifest, or something is wrong.
    if (same && was.manifest !== manifestSha)
      throw new VmImageError(
        `refusing the VM image manifest ${r.url}: mirab-guest ${version} is installed from another manifest (sha256 ${was.manifest}, this one is ${manifestSha}); a version never changes`,
      )
    // The image.json this image replaces (from before the layers), by its
    // sha256: what the next version's install may remove, if still the same.
    const legacyRecord = await readFile(join(dir, LEGACY_RECORD)).catch(
      () => undefined,
    )
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
    // Whether this replaces the image from before the layers, trusted or
    // not: one that verified with the Ed25519 key is never booted by this
    // mirab, but its files still go with the next version, as they did.
    const prior = readRecord(o.configDir)
    const replacesLegacy =
      prior?.source === 'release' &&
      prior.platform === platform &&
      prior.layout === 1
    const record: ImageRecord = {
      source: 'release',
      name: 'mirab-guest',
      layout: 2,
      version,
      platform,
      protocol: manifest.protocol,
      min_mirab: manifest.min_mirab,
      commit: manifest.commit,
      manifest: manifestSha,
      key: guestKeysId(publicKeys),
      files: Object.fromEntries(plan.base.map((t) => [t.name, refOf(t.entry)])),
      // Every layer of the version; the ones not asked for have no file yet.
      layers: r.layers.map((l) => ({
        ...refOf(l),
        name: l.name,
        version: l.version,
        requires: l.requires,
      })),
      // A layer added to the version already installed changes no file a
      // VM could be using: the generation before stays the one it was.
      previous:
        !was || was.layout === 1
          ? []
          : same
            ? was.previous
            : [
                ...Object.values(was.files).map((f) => f.path),
                ...was.layers.map((l) => l.path),
              ],
      ...(replacesLegacy && legacyRecord
        ? { legacy: sha(legacyRecord) }
        : same && was.legacy
          ? { legacy: was.legacy }
          : {}),
    }
    // The record is written whole in the stage and reaches the disk before
    // anything moves.
    const staged = join(stage, RECORD)
    const fh = await open(staged, 'w', 0o644)
    try {
      await fh.writeFile(JSON.stringify(record, null, 2) + '\n')
      await fh.sync()
    } finally {
      await fh.close()
    }
    if (watchdog.signal.aborted) throw watchdog.signal.reason
    // Each new file goes into the store under its own sha256: a name no
    // installed image uses yet, so nothing a VM is reading changes.
    await mkdir(join(dir, STORE), { recursive: true, mode: 0o700 })
    for (const [i, t] of missing.entries()) {
      const from = join(stage, String(i))
      const to = join(dir, refOf(t.entry).path)
      // Read-only: a store file is never written again.
      await chmod(from, t.name === 'vz' || t.name === 'agent' ? 0o555 : 0o444)
      await mkdir(dirname(to), { recursive: true, mode: 0o700 })
      await rename(from, to)
      await syncDir(dirname(to))
    }
    await syncDir(join(dir, STORE))
    // The switch: one rename. Before it every VM start reads the old record
    // and its files; after it, the new one. Neither sees a mix.
    await rename(staged, join(dir, RECORD))
    await syncDir(dir)
    await sweepStore(
      dir,
      record,
      // The image from before the layers goes one version after it was
      // replaced, and only if its record is still the one replaced: a
      // protocol-2 mirab that has installed since keeps what it installed.
      !!was?.legacy &&
        !same &&
        !!legacyRecord &&
        sha(legacyRecord) === was.legacy,
    )
    log(`VM image mirab-guest ${version} verified and installed`)
    return missing.length === 0 && was?.version === version
      ? 'installed'
      : 'downloaded'
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/** Remove what no record names any more: store files, except this record's
 *  and the ones the record before it named (a VM that read that record may
 *  still be opening them; one already running has them open, and a removed
 *  file stays until it is closed). `legacy`: also the image from before the
 *  layers, its flat files and its record together, so a protocol-2 mirab
 *  that comes back finds nothing installed and fetches its own image, rather
 *  than a record without files. */
async function sweepStore(dir: string, record: ImageRecord, legacy: boolean) {
  const keep = new Set([
    ...Object.values(record.files).map((f) => f.path),
    ...record.layers.map((l) => l.path),
    ...record.previous,
  ])
  const list = (path: string) => readdir(join(dir, path)).catch(() => [])
  const stored: string[] = []
  for (const sha of await list(STORE))
    for (const name of await list(`${STORE}/${sha}`))
      stored.push(`${STORE}/${sha}/${name}`)
  await Promise.all(
    [
      ...stored.filter((path) => !keep.has(path)),
      // The record first: never a record that names files already gone.
      ...(legacy ? [LEGACY_RECORD, ...Object.values(FLAT)] : []),
    ].map((path) => rm(join(dir, path), { force: true })),
  )
  // A sha256's directory goes with its last file.
  for (const sha of await list(STORE))
    await rmdir(join(dir, STORE, sha)).catch(() => {})
}

/** sha256 of a file, read as a stream. */
async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/**
 * `prepare` reads every installed store file again and checks its sha256: a
 * VM start trusts a file by its size, and a file kept from an earlier version
 * is never downloaded again, so this is where a damaged one is found. A file
 * that is not what its record says is removed (the download that follows
 * fetches it again) and named in the log. Returns the layers removed.
 */
async function verifyStore(
  configDir: string,
  log: (line: string) => void,
): Promise<string[]> {
  const record = readRecord(configDir)
  if (record?.source !== 'release' || record.layout !== 2) return []
  const dir = join(configDir, 'vm')
  const damaged: string[] = []
  const check = async (name: string, f: FileRef, layer: boolean) => {
    if (!present(dir, f)) return
    if ((await fileSha256(join(dir, f.path))) === f.sha256) return
    log(
      `the installed ${name} (${f.path}) is not the file that was installed (its sha256 differs): fetching it again`,
    )
    await rm(join(dir, f.path), { force: true })
    if (layer) damaged.push(name)
  }
  for (const [role, f] of Object.entries(record.files))
    await check(role, f, false)
  for (const l of record.layers) await check(l.name, l, true)
  return damaged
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

const ZEROS = Buffer.alloc(64 * 1024)
const allZero = (chunk: Buffer) => {
  for (let at = 0; at < chunk.length; at += ZEROS.length) {
    const piece = chunk.subarray(at, at + ZEROS.length)
    if (!piece.equals(ZEROS.subarray(0, piece.length))) return false
  }
  return true
}

/** A file written as it streams in, with its runs of zeros left as holes:
 *  the base rootfs is a 3 GiB image holding a few hundred MB, and takes that
 *  much disk, not 3 GiB. Its bytes read back the same. */
function sparseFile(path: string, mode: number): Writable {
  let fh: Awaited<ReturnType<typeof open>> | undefined
  let at = 0
  const close = async () => {
    const h = fh
    fh = undefined
    await h?.close()
  }
  return new Writable({
    construct(done) {
      open(path, 'w', mode).then((h) => {
        fh = h
        done()
      }, done)
    },
    write(chunk: Buffer, _enc, done) {
      const start = at
      at += chunk.length
      if (allZero(chunk)) return done()
      fh!.write(chunk, 0, chunk.length, start).then(() => done(), done)
    },
    final(done) {
      // The length, when the file ends in a hole.
      fh!
        .truncate(at)
        .then(close)
        .then(() => done(), done)
    },
    destroy(error, done) {
      close().then(
        () => done(error),
        () => done(error),
      )
    },
  })
}

async function downloadFile(
  url: string,
  want: VmFileEntry,
  to: string,
  role: string,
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
      // A `.gz` is unpacked on the way in; a layer (squashfs, compressed
      // inside) is installed as it is, and checked twice all the same.
      url.endsWith('.gz') ? createGunzip() : new PassThrough(),
      unpacked.tap,
      sparseFile(to, 0o600),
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
