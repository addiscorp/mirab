// A stand-in for mirab-guest on mirab-releases (src/isolation/guest-image.ts
// has the layout): versions laid out as guest.yml uploads them, the manifest
// written and signed by scripts/vm-release.ts's own functions, with a
// throwaway Ed25519 key made per test run (never the release key).
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  guestManifestJson,
  guestManifestSchema,
  guestVersion,
  protocolLatestPath,
  type GuestManifest,
} from '../../src/isolation/guest-image'
import { GUEST_PROTOCOL } from '../../src/isolation/session'
import { VM_PLATFORMS, type VmPlatform } from '../../src/isolation/image'
import { signGuestManifest, writeVmManifest } from '../vm-release'

export interface GuestKey {
  privatePem: string
  publicPem: string
}

/** A new Ed25519 key pair, PKCS#8 and SPKI PEM, as `openssl genpkey
 *  -algorithm ed25519` and `openssl pkey -pubout` write them. */
export function throwawayKey(): GuestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
  }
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

/**
 * Lay mirab-guest `version` out in `<dir>` and return its files by bucket
 * path (`<version>/manifest.json`, `<version>/<platform>/<name>.gz`, …).
 * `contents` gives each platform's role bytes (gzipped here); `edit`
 * changes the manifest before it is signed; `tamper` changes anything after.
 */
export async function publishGuest(
  dir: string,
  o: {
    version: string
    key: GuestKey
    contents: Partial<Record<VmPlatform, Record<string, Buffer>>>
    edit?: (m: GuestManifest) => void
    tamper?: (dir: string) => Promise<void>
  },
): Promise<Map<string, Buffer>> {
  for (const [platform, roles] of Object.entries(o.contents)) {
    await mkdir(join(dir, platform), { recursive: true })
    const names = VM_PLATFORMS[platform as VmPlatform] as Record<string, string>
    for (const [role, bytes] of Object.entries(roles))
      await writeFile(join(dir, platform, `${names[role]}.gz`), gzipSync(bytes))
  }
  const manifestPath = join(dir, 'manifest.json')
  await writeVmManifest(dir, { version: o.version, commit: 'abc123' })
  if (o.edit) {
    const m = JSON.parse(await readFile(manifestPath, 'utf8'))
    o.edit(m)
    await writeFile(manifestPath, guestManifestJson(m))
  }
  await writeFile(
    `${manifestPath}.sig`,
    signGuestManifest(await readFile(manifestPath), o.key.privatePem),
  )
  await o.tamper?.(dir)
  const files = new Map<string, Buffer>()
  for (const name of ['manifest.json', 'manifest.json.sig'])
    if (existsSync(join(dir, name)))
      files.set(`${o.version}/${name}`, await readFile(join(dir, name)))
  for (const platform of Object.keys(VM_PLATFORMS))
    if (existsSync(join(dir, platform)))
      for (const name of await readdir(join(dir, platform)))
        files.set(
          `${o.version}/${platform}/${name}`,
          await readFile(join(dir, platform, name)),
        )
  return files
}

/** A manifest object for tests that build one by hand. */
export const parseManifest = (bytes: Buffer) =>
  guestManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
