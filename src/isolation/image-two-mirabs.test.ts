// A mirab from before the layers (guest protocol 2: 0.2.3 at 24cd6b0, what
// Ava canaries shipped) and this one on the same config dir: an app rolled
// back, or an older CLI beside a newer app. Each keeps its own record
// (image.json, guest.json) and its own files, so both keep starting VMs and
// preparing. The old side is that mirab's own code, verbatim
// (scripts/fixtures/protocol-2), against a stand-in bucket holding what
// guest.yml published for each protocol: protocol-2 images signed with an
// Ed25519 key, as they were (the old mirab checks that, and only that), and
// this mirab's signed with LMS and ML-DSA-87.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  latestJson,
  publishGuest,
  setLatest,
  throwawayKeys,
  versionAt,
} from '../../scripts/fixtures/guest-bucket'
import {
  ensureVmImage as oldEnsure,
  installedGuestVersion as oldInstalled,
  releaseImageInstalled as oldReleaseInstalled,
  vmImagePaths as oldPaths,
} from '../../scripts/fixtures/protocol-2/image'
import { GUEST_PROTOCOL } from './session'
import {
  ensureVmImage,
  installedGuestVersion,
  releaseImageInstalled,
  vmImagePaths,
} from './image'
import { hostConfigSchema } from './index'

const platform = 'linux-x64' as const
const key = throwawayKeys()
/** The old mirab's key: Ed25519, as protocol-2 images were signed. */
const oldKey = generateKeyPairSync('ed25519')
const oldPem = oldKey.publicKey.export({
  type: 'spki',
  format: 'pem',
}) as string
/** Protocol-2 images (one rootfs), then protocol-3 ones, in time. */
const P1 = versionAt(1_796_200_000),
  V1 = versionAt(1_796_286_400),
  P2 = versionAt(1_796_300_000),
  V2 = versionAt(1_796_372_800)
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

let root: string
let bucket = new Map<string, Buffer>()
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const body = bucket.get(new URL(req.url).pathname.slice(1))
    return body
      ? new Response(new Blob([new Uint8Array(body)]))
      : new Response('no', { status: 404 })
  },
})
const base = `http://127.0.0.1:${server.port}`
const offline = 'http://127.0.0.1:9'

/** A protocol-2 version as guest.yml published it before the layers:
 *  `<version>/<platform>/<name>.gz`, one signed manifest. */
function publishOld(version: string, tag: string) {
  const files = {
    kernel: ['vmlinux', Buffer.from(`an old kernel ${tag} `.repeat(2000))],
    rootfs: ['rootfs.ext4', Buffer.from(`one rootfs ${tag} `.repeat(2000))],
  } as const
  const roles: Record<string, unknown> = {}
  for (const [role, [name, bytes]] of Object.entries(files)) {
    const gz = gzipSync(bytes)
    bucket.set(`${version}/${platform}/${name}.gz`, gz)
    roles[role] = {
      file: `${platform}/${name}.gz`,
      sha256: sha256(gz),
      size: gz.length,
      unpacked: { sha256: sha256(bytes), size: bytes.length },
    }
  }
  const manifest = Buffer.from(
    JSON.stringify(
      {
        name: 'mirab-guest',
        version,
        protocol: 2,
        min_mirab: '0.2.3',
        commit: 'abc123',
        published_at: new Date().toISOString(),
        platforms: { [platform]: roles },
      },
      null,
      2,
    ) + '\n',
  )
  bucket.set(`${version}/manifest.json`, manifest)
  bucket.set(
    `${version}/manifest.json.sig`,
    Buffer.from(
      sign(null, manifest, oldKey.privateKey).toString('base64') + '\n',
    ),
  )
  bucket.set('protocol-2/latest.json', latestJson(version))
  return files
}
async function publishNew(version: string, tag: string) {
  const dir = await mkdtemp(join(root, 'bucket-'))
  const files = await publishGuest(dir, {
    version,
    key,
    contents: {
      [platform]: {
        kernel: Buffer.from(`a kernel ${tag} `.repeat(2000)),
        rootfs: Buffer.from(`a base ${tag} `.repeat(2000)),
      },
    },
    layers: {
      [platform]: [
        { name: 'bun', bytes: Buffer.from(`hsqs bun ${tag} `.repeat(2000)) },
      ],
    },
  })
  for (const [k, v] of files) bucket.set(k, v)
  // guest.yml moves this protocol's pointer and latest.json; never protocol 2's.
  setLatest(bucket, version, GUEST_PROTOCOL)
}

const configDir = async () => {
  await mkdir(join(root, 'config'), { recursive: true })
  return mkdtemp(join(root, 'config', 'c-'))
}
const opts = (configDir: string, more: object = {}) => ({
  configDir,
  base,
  platform,
  publicKey: oldPem,
  publicKeys: key.publicKeys,
  bundledVz: null,
  stampDamaged: null,
  ...more,
})

beforeAll(async () => {
  await mkdir(resolve('.tmp'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/two-mirabs-'))
})
afterAll(async () => {
  server.stop(true)
  await rm(root, { recursive: true, force: true })
})

describe('a protocol-2 mirab and this one share a config dir', () => {
  test('after this mirab installs the layered image, the old mirab still starts VMs offline and prepares; each then updates its own image', async () => {
    bucket = new Map()
    const old1 = publishOld(P1, 'one')
    const dir = await configDir()
    // The old mirab was here first (Ava before its update).
    expect(await oldEnsure(opts(dir))).toBe('downloaded')
    const oldRecord = await readFile(oldPaths(dir).record)

    // This mirab, on the same dir: it doesn't take that image (signed with
    // the Ed25519 key, before the post-quantum keys), so `prepare` installs
    // the layered one, beside it.
    expect(releaseImageInstalled(dir, platform, opts(dir))).toBe(false)
    await publishNew(V1, 'one')
    expect(await ensureVmImage(opts(dir, { update: true }))).toBe('downloaded')
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(vmImagePaths(dir).record).toBe(join(dir, 'vm', 'guest.json'))
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual(['bun'])
    // The old mirab's record is byte for byte what it wrote.
    expect((await readFile(oldPaths(dir).record)).equals(oldRecord)).toBe(true)

    // Rolled back: the old mirab finds its image installed, starts VMs with
    // no network, and `prepare` is content (it is on protocol 2's latest).
    // Before the fix both threw "refusing to downgrade the VM image".
    expect(oldInstalled(dir)).toBe(P1)
    expect(oldReleaseInstalled(dir, platform, opts(dir))).toBe(true)
    expect(await oldEnsure(opts(dir, { base: offline }))).toBe('installed')
    expect(await oldEnsure(opts(dir, { update: true }))).toBe('installed')
    expect((await readFile(oldPaths(dir).rootfs)).equals(old1.rootfs[1])).toBe(
      true,
    )

    // A newer protocol-2 image, were one published: the old mirab takes it,
    // in its own files, and this mirab's image is untouched.
    const old2 = publishOld(P2, 'two')
    expect(await oldEnsure(opts(dir, { update: true }))).toBe('downloaded')
    expect(oldInstalled(dir)).toBe(P2)
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(await ensureVmImage(opts(dir, { base: offline }))).toBe('installed')
    const vm = hostConfigSchema(dir).parse({ vm: {} }).vm!
    expect(vm.rootfs).toContain('/vm/store/')
    expect(vm.layers?.map((l) => l.name)).toEqual(['bun'])

    // This mirab's next version leaves the old mirab's image alone: it is
    // not the one this mirab replaced (the old mirab installed since).
    await publishNew(V2, 'two')
    expect(await ensureVmImage(opts(dir, { update: true }))).toBe('downloaded')
    expect(installedGuestVersion(dir)).toBe(V2)
    expect(await oldEnsure(opts(dir, { base: offline }))).toBe('installed')
    expect((await readFile(oldPaths(dir).rootfs)).equals(old2.rootfs[1])).toBe(
      true,
    )
  })

  test('the image this mirab replaced goes with the next version, record and files together: an old mirab that comes back fetches its own again', async () => {
    bucket = new Map()
    publishOld(P1, 'one')
    const dir = await configDir()
    await oldEnsure(opts(dir))
    const flat = [oldPaths(dir).kernel, oldPaths(dir).rootfs]
    await publishNew(V1, 'one')
    await ensureVmImage(opts(dir, { update: true }))
    // One version on: the old image is still there (a rollback works
    // offline) ...
    for (const f of [...flat, oldPaths(dir).record])
      expect(existsSync(f)).toBe(true)
    // ... adding a layer to the installed version doesn't count as the next,
    await ensureVmImage(opts(dir, { programs: ['bun'] }))
    expect(existsSync(oldPaths(dir).record)).toBe(true)
    // ... and with the next version it goes, whole: no record without files.
    await publishNew(V2, 'two')
    expect(await ensureVmImage(opts(dir, { update: true }))).toBe('downloaded')
    for (const f of [...flat, oldPaths(dir).record])
      expect(existsSync(f)).toBe(false)

    // The old mirab, back on this dir: nothing installed, so it fetches
    // protocol 2's latest (no downgrade refusal: it never sees guest.json).
    expect(oldInstalled(dir)).toBeUndefined()
    await expect(oldEnsure(opts(dir, { base: offline }))).rejects.toThrow(
      /could not fetch the VM image/,
    )
    expect(await oldEnsure(opts(dir))).toBe('downloaded')
    expect(oldInstalled(dir)).toBe(P1)
    expect(installedGuestVersion(dir)).toBe(V2)
    expect(await ensureVmImage(opts(dir, { base: offline }))).toBe('installed')
  })
})
