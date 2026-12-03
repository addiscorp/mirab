// VERBATIM from addiscorp/mirab main at 24cd6b0 (mirab 0.2.3, guest protocol
// 2), the last mirab before the layered image: src/isolation/guest-image.ts. Only its imports of
// package.json and ./session are repointed. src/isolation/image-two-mirabs.test.ts
// runs it against a config dir the current mirab has installed into, to
// prove a shipped protocol-2 mirab keeps working there. Never edit it to
// make a test pass: it stands for binaries that are already on machines.
// mirab-guest: the guest image as a rolling release (APS 29 as amended by
// Sami on 2 Dec, addiscorp/aps#29). Every image build publishes a new
// version and moves one `latest` pointer; there is no canary or stable for
// the image. mirab itself keeps semver, canary then stable (APS 9).
//
// On mirab-releases.addis.gg (R2 mirab-releases), under mirab-guest/:
//   latest.json                       {"name":"mirab-guest","version":"v…"}: unsigned,
//                                     only a pointer; everything it names is checked
//   <version>/manifest.json           GuestManifest: protocol, min_mirab, sha256 per file
//   <version>/manifest.json.sig       base64 of the 64-byte Ed25519 signature of
//                                     manifest.json's exact bytes, one line
//   <version>/<platform>/<name>.gz    one gzip per role
//   <version>/components.json         what the image is built from (guest inventory
//                                     plus each image's Ubuntu packages)
// Old versions stay, so a named version can be installed again (a rollback).
//
// mirab verifies the signature against GUEST_PUBLIC_KEY, the key in its own
// source, before it reads a single field of the manifest; then each file
// against the manifest's sha256 (src/isolation/image.ts).
import { createHash } from 'node:crypto'
import { z } from 'zod'
import pkg from '../../../package.json'

/** The release workflow's signing key (guest.yml, secret
 *  MIRAB_GUEST_SIGNING_KEY in the `release` environment), public half.
 *  Rotating it is a mirab release with the new key here. */
export const GUEST_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAWP06yH1Y7hBgdqWarqKpGq2J2RMrYG+d/4GlP4xTcks=
-----END PUBLIC KEY-----
`

/** The oldest mirab an image speaking each guest protocol runs under. A
 *  protocol's row never changes once an image with it is published: an image
 *  that needs a newer mirab is a new protocol (GUEST_PROTOCOL, with a new
 *  row), so the per-protocol `latest` an older mirab follows never leads to
 *  an image it can't run. */
export const MIN_MIRAB_BY_PROTOCOL: Readonly<Record<number, string>> = {
  2: '0.2.3',
}

/** The oldest mirab-guest this source accepts from a `latest` pointer: raise
 *  it to retire an image (a hole found in it). A version named on purpose
 *  may still be older. The release stamps a newer floor, the verified
 *  `latest` when it was packaged (lib/release.json `guest_floor`). */
export const GUEST_FLOOR = 'v2026-12-02-1796194800'

/** How old `latest` may be before `prepare` says it looks frozen. */
export const GUEST_STALE_DAYS = 14

/** This mirab's version for `min_mirab`: a canary counts as its base. */
export const MIRAB_BASE_VERSION: string = pkg.version.replace(/-.*$/, '')

/** MST is fixed at UTC−7 all year (APS 29: the daily run is 02:00 MST). */
const MST_OFFSET_S = 7 * 3600

/** `v<YYYY-MM-DD in MST>-<unix epoch seconds>`, e.g. `v2026-12-02-1796225574`. */
export const GUEST_VERSION_RE = /^v(\d{4}-\d{2}-\d{2})-(\d{10})$/

/** The version of an image published at `at`. */
export function guestVersion(at: Date = new Date()): string {
  const epoch = Math.floor(at.getTime() / 1000)
  return `v${mstDate(epoch)}-${epoch}`
}

const mstDate = (epoch: number) =>
  new Date((epoch - MST_OFFSET_S) * 1000).toISOString().slice(0, 10)

/** The epoch seconds of a version, or undefined when it isn't one: the date
 *  must be the MST date of the epoch, so a version sorts by time as text. */
export function guestVersionEpoch(version: string): number | undefined {
  const m = GUEST_VERSION_RE.exec(version)
  if (!m) return undefined
  const epoch = Number(m[2])
  return mstDate(epoch) === m[1] ? epoch : undefined
}

export const guestVersionSchema = z
  .string()
  .refine((v) => guestVersionEpoch(v) !== undefined, {
    message:
      'not a mirab-guest version (v<YYYY-MM-DD in MST>-<unix epoch seconds>)',
  })

const semver = z.string().regex(/^\d+\.\d+\.\d+$/)

/** a < b: -1, equal: 0, a > b: 1 (plain X.Y.Z). */
export function compareSemver(a: string, b: string): number {
  const x = a.split('.').map(Number),
    y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
  return 0
}

/** mirab-guest/latest.json. */
export const guestLatestSchema = z.object({
  name: z.literal('mirab-guest'),
  version: guestVersionSchema,
})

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
export type GuestFileEntry = z.infer<typeof entry>

/** mirab-guest/<version>/manifest.json. */
export const guestManifestSchema = z.object({
  name: z.literal('mirab-guest'),
  version: guestVersionSchema,
  /** The guest-agent protocol the image's agent speaks (GUEST_PROTOCOL). */
  protocol: z.number().int(),
  /** The oldest mirab that runs it (GUEST_MIN_MIRAB when it was built). */
  min_mirab: semver,
  commit: z.string(),
  /** When guest.yml published it (ISO 8601): how old `latest` is. */
  published_at: z.string().datetime(),
  /** components.json next to it, so what the site shows is signed too. */
  components: z.object({ sha256: hex, size }).optional(),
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
export type GuestManifest = z.infer<typeof guestManifestSchema>

/** The manifest's bytes, as the release writes them (and signs them). */
export const guestManifestJson = (m: GuestManifest) =>
  JSON.stringify(m, null, 2) + '\n'

/** Why this mirab can't run an image that speaks `protocol` and needs
 *  `min_mirab`, or undefined when it can. */
export function incompatibility(
  image: { protocol: number; min_mirab: string },
  protocol: number,
  mirab: string = MIRAB_BASE_VERSION,
): string | undefined {
  if (image.protocol !== protocol)
    return `its guest agent speaks protocol ${image.protocol}, this mirab speaks ${protocol}`
  if (compareSemver(mirab, image.min_mirab) < 0)
    return `it needs mirab ${image.min_mirab} or newer, this is mirab ${mirab}`
  return undefined
}

/** The pointer a mirab that speaks `protocol` follows: the newest image for
 *  that protocol. A protocol bump leaves the old pointer on its last image. */
export const protocolLatestPath = (protocol: number) =>
  `protocol-${protocol}/latest.json`

/** The newer of two mirab-guest versions (by epoch). */
export const newerGuestVersion = (a: string, b: string) =>
  guestVersionEpoch(a)! >= guestVersionEpoch(b)! ? a : b

const pemDer = (pem: string) =>
  Buffer.from(
    pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, ''),
    'base64',
  )

/** sha256 of the key's DER (SubjectPublicKeyInfo): what lib/release.json
 *  stamps as `guest_key`. */
export const keyFingerprint = (pem: string) =>
  createHash('sha256').update(pemDer(pem)).digest('hex')

/** The signature file's text: base64 of 64 raw bytes, nothing else but
 *  surrounding whitespace. */
export function parseSignature(
  text: string,
): Uint8Array<ArrayBuffer> | undefined {
  const t = text.trim()
  if (!/^[A-Za-z0-9+/]{86}==$/.test(t)) return undefined
  const raw = Buffer.from(t, 'base64')
  return raw.length === 64 ? new Uint8Array(raw) : undefined
}

/** `bytes` were signed by the private half of `publicKeyPem` (Ed25519, as
 *  `openssl pkeyutl -sign -rawin` and node's `sign(null, …)` sign). Any
 *  malformed key or signature is false, never a throw. */
export async function verifyGuestSignature(
  bytes: Uint8Array,
  signatureText: string,
  publicKeyPem: string,
): Promise<boolean> {
  const sig = parseSignature(signatureText)
  if (!sig) return false
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      pemDer(publicKeyPem),
      { name: 'Ed25519' },
      false,
      ['verify'],
    )
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      sig,
      new Uint8Array(bytes),
    )
  } catch {
    return false
  }
}
