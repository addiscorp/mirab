// A stand-in for mirab-guest on mirab-releases (src/isolation/guest-image.ts
// has the layout): versions laid out as guest.yml uploads them, the manifest
// written by scripts/vm-release.ts's own functions and signed with
// throwaway LMS and ML-DSA-87 keys made per test run (never the signer's).
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  GUEST_SIGNATURES,
  guestManifestJson,
  guestManifestSchema,
  guestVersion,
  protocolLatestPath,
  type GuestLayerEntry,
  type GuestManifest,
} from '../../src/isolation/guest-image'
import { GUEST_PROTOCOL } from '../../src/isolation/session'
import { VM_PLATFORMS, type VmPlatform } from '../../src/isolation/image'
import { throwawayKeys, type PqTestKeys } from './pq-keys'
import { stageBlob, writeVmManifest, type PlatformEntries } from '../vm-release'

export type GuestKey = PqTestKeys
export { throwawayKeys }

/** Both signature files for `manifestPath`'s bytes, next to it. */
export async function signManifestFile(manifestPath: string, key: GuestKey) {
  const sigs = key.sign(await readFile(manifestPath))
  for (const [kind, name] of Object.entries(GUEST_SIGNATURES))
    await writeFile(
      join(manifestPath, '..', name),
      sigs[kind as keyof typeof GUEST_SIGNATURES],
    )
}

/** `version`'s signature files for `bytes`, by bucket path. */
export function signatureFiles(
  version: string,
  bytes: Uint8Array,
  key: GuestKey,
): [string, Buffer][] {
  const sigs = key.sign(bytes)
  return Object.entries(GUEST_SIGNATURES).map(([kind, name]) => [
    `${version}/${name}`,
    Buffer.from(sigs[kind as keyof typeof GUEST_SIGNATURES]),
  ])
}

/** The version of an image published `epoch` seconds after 1970. */
export const versionAt = (epoch: number) => guestVersion(new Date(epoch * 1000))

/** `latest.json` naming `version`. */
export const latestJson = (version: string) =>
  Buffer.from(JSON.stringify({ name: 'mirab-guest', version }) + '\n')

/** The pointer this mirab follows: its guest protocol's latest. */
export const POINTER = protocolLatestPath(GUEST_PROTOCOL)

/** Point `latest.json` and its protocol's pointer at `version`. */
export function setLatest(
  bucket: Map<string, Buffer>,
  version: string,
  protocol: number = GUEST_PROTOCOL,
) {
  bucket.set('latest.json', latestJson(version))
  bucket.set(protocolLatestPath(protocol), latestJson(version))
}

/** A tool layer for a stand-in version: its bytes are published as they are
 *  (`<name>.sqfs`), as a real layer's squashfs image is. */
export interface FixtureLayer {
  name: string
  bytes: Buffer
  version?: string
  requires?: string[]
  /** The input key the build would have given it. */
  inputs?: string
}

/**
 * Lay mirab-guest `version` out in `<dir>` and return its files by bucket
 * path (`<version>/manifest.json`, `blobs/<sha256>/<name>`, …), as guest.yml
 * uploads them. `contents` gives each platform's role bytes (gzipped here)
 * and `layers` its tool layers; `edit` changes the manifest before it is
 * signed; `tamper` changes anything after.
 */
export async function publishGuest(
  dir: string,
  o: {
    version: string
    key: GuestKey
    contents: Partial<Record<VmPlatform, Record<string, Buffer>>>
    layers?: Partial<Record<VmPlatform, FixtureLayer[]>>
    edit?: (m: GuestManifest) => void
    tamper?: (dir: string) => Promise<void>
  },
): Promise<Map<string, Buffer>> {
  const platforms: Partial<Record<VmPlatform, PlatformEntries>> = {}
  const raw = join(dir, '.raw')
  await mkdir(raw, { recursive: true })
  const blob = async (bytes: Buffer, name: string, inputs?: string) => {
    await writeFile(join(raw, name), bytes)
    return stageBlob(dir, join(raw, name), name, inputs)
  }
  for (const [platform, roles] of Object.entries(o.contents)) {
    const names = VM_PLATFORMS[platform as VmPlatform] as Record<string, string>
    const entries: Record<string, unknown> = {}
    for (const [role, bytes] of Object.entries(roles))
      entries[role] = await blob(bytes, `${names[role]}.gz`)
    const layers: GuestLayerEntry[] = []
    for (const l of o.layers?.[platform as VmPlatform] ?? [])
      layers.push({
        ...(await blob(l.bytes, `${l.name}.sqfs`, l.inputs)),
        name: l.name,
        version: l.version ?? '1.0.0',
        requires: l.requires ?? [],
      })
    platforms[platform as VmPlatform] = { ...entries, layers }
  }
  const manifestPath = join(dir, 'manifest.json')
  await writeVmManifest(dir, {
    version: o.version,
    platforms,
    commit: 'abc123',
  })
  if (o.edit) {
    const m = JSON.parse(await readFile(manifestPath, 'utf8'))
    o.edit(m)
    await writeFile(manifestPath, guestManifestJson(m))
  }
  await signManifestFile(manifestPath, o.key)
  await o.tamper?.(dir)
  const files = new Map<string, Buffer>()
  for (const name of ['manifest.json', ...Object.values(GUEST_SIGNATURES)])
    if (existsSync(join(dir, name)))
      files.set(`${o.version}/${name}`, await readFile(join(dir, name)))
  for (const sha of await readdir(join(dir, 'blobs')))
    for (const name of await readdir(join(dir, 'blobs', sha)))
      files.set(
        `blobs/${sha}/${name}`,
        await readFile(join(dir, 'blobs', sha, name)),
      )
  return files
}

/** A manifest object for tests that build one by hand. */
export const parseManifest = (bytes: Buffer) =>
  guestManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
