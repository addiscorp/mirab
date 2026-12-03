// First VM use fetches the published guest image, mirab-guest. A stand-in
// bucket (Bun.serve) holds versions laid out exactly as guest.yml uploads
// them, the manifest written and signed by scripts/vm-release.ts's own
// functions with a throwaway key (scripts/fixtures/guest-bucket.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  latestJson,
  POINTER,
  setLatest,
  publishGuest,
  signatureFiles,
  throwawayKeys,
  versionAt,
  type GuestKey,
} from '../../scripts/fixtures/guest-bucket'
import {
  checkLatestCommit,
  checkLatestMoves,
  checkSignedManifest,
  installGuest,
  verifiedLatest,
} from '../../scripts/vm-release'
import {
  MIN_MIRAB_BY_PROTOCOL,
  GUEST_FLOOR,
  GUEST_PUBLIC_KEYS,
  GUEST_SIGNATURES,
  guestKeyFingerprints,
  guestKeysId,
  guestVersion,
  guestVersionEpoch,
  MIRAB_BASE_VERSION,
  verifyGuestSignatures,
  type GuestPublicKeys,
} from './guest-image'
import {
  defaultVz,
  ensureVmImage,
  guestImageInfo,
  installedGuestVersion,
  readStamp,
  releaseImageInstalled,
  VM_PLATFORMS,
  vmImagePaths,
  vmPlatform,
  type VmPlatform,
  type VmRole,
} from './image'
import {
  assertCanIsolate,
  describe as describeIsolation,
  loadHostConfig,
  prepareVm,
  resolveForHost,
  type HostConfig,
  type Probes,
} from './index'
import { GUEST_PROTOCOL } from './session'

/** The same gzip with another OS byte in its header: it unpacks to the same
 *  bytes and has the same size, so only its sha256 differs. */
const sameBytesOtherStream = (bytes: Buffer) => {
  const gz = gzipSync(bytes)
  gz[9] = gz[9] === 255 ? 0 : 255
  return gz
}

const platform: VmPlatform = vmPlatform() ?? 'linux-x64'
const roles = VM_PLATFORMS[platform] as Record<string, string>
const bytesFor = (tag: string) =>
  Object.fromEntries(
    Object.keys(roles).map((role) => [
      role,
      Buffer.from(`${role} bytes for ${platform} ${tag} `.repeat(40_000)),
    ]),
  ) as Record<string, Buffer>
const contents = bytesFor('one')

const key: GuestKey = throwawayKeys()
/** Versions a day apart, oldest first. */
const V1 = versionAt(1_796_200_000),
  V2 = versionAt(1_796_286_400),
  V3 = versionAt(1_796_372_800)

let root: string
/** The stand-in mirab-guest root: bucket path → bytes. */
let bucket = new Map<string, Buffer>()
let requests: string[] = []
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname.slice(1)
    requests.push(path)
    const body = bucket.get(path)
    return body
      ? new Response(new Blob([new Uint8Array(body)]))
      : new Response('no', { status: 404 })
  },
})
const base = `http://127.0.0.1:${server.port}`
const offline = 'http://127.0.0.1:9' // discard port: connection refused

/** Put mirab-guest `version` on the stand-in bucket (and, by default, point
 *  latest.json at it). */
async function publish(
  version: string,
  o: {
    contents?: Record<string, Buffer>
    signWith?: GuestKey
    edit?: Parameters<typeof publishGuest>[1]['edit']
    tamper?: (dir: string) => Promise<void>
    latest?: boolean
  } = {},
) {
  const dir = await mkdtemp(join(root, 'bucket-'))
  const files = await publishGuest(dir, {
    version,
    key: o.signWith ?? key,
    contents: { [platform]: o.contents ?? contents },
    edit: o.edit,
    tamper: o.tamper,
  })
  for (const k of [...bucket.keys()])
    if (k.startsWith(`${version}/`)) bucket.delete(k)
  for (const [k, v] of files) bucket.set(k, v)
  if (o.latest !== false) setLatest(bucket, version)
  return dir
}

const configDir = async () => {
  await mkdir(join(root, 'config'), { recursive: true })
  return mkdtemp(join(root, 'config', 'c-'))
}

/** The options every test fetches with: the stand-in bucket and its key. */
const at = (configDir: string, more: object = {}) => ({
  configDir,
  base,
  platform,
  publicKeys: key.publicKeys,
  bundledVz: null,
  stampDamaged: null,
  ...more,
})

const installedFiles = async (dir: string) =>
  (await readdir(vmImagePaths(dir).dir)).filter((n) => !n.startsWith('.lock'))

beforeAll(async () => {
  await mkdir(resolve('.tmp'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/vm-image-'))
})
afterAll(async () => {
  server.stop(true)
  await rm(root, { recursive: true, force: true })
})

describe('published VM image', () => {
  test('first use resolves latest, verifies the signed manifest, downloads and installs it; later uses stay offline', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    const lines: string[] = []
    requests = []
    expect(
      await ensureVmImage(at(dir, { log: (l: string) => lines.push(l) })),
    ).toBe('downloaded')
    const paths = vmImagePaths(dir)
    for (const role of Object.keys(roles))
      expect(
        (await readFile(paths[role as VmRole])).equals(contents[role]!),
      ).toBe(true)
    expect(requests.slice(0, 4)).toEqual([
      POINTER,
      `${V1}/manifest.json`,
      `${V1}/manifest.json.sig.lms`,
      `${V1}/manifest.json.sig.mldsa87`,
    ])
    expect(lines.join('\n')).toMatch(
      /downloading the VM image mirab-guest v.* %|downloading the VM image mirab-guest .*%/s,
    )
    const record = JSON.parse(await readFile(paths.record, 'utf8'))
    expect(record).toMatchObject({
      source: 'release',
      name: 'mirab-guest',
      version: V1,
      platform,
      protocol: GUEST_PROTOCOL,
      min_mirab: MIN_MIRAB_BY_PROTOCOL[GUEST_PROTOCOL],
      key: guestKeysId(key.publicKeys),
    })
    expect(installedGuestVersion(dir)).toBe(V1)
    // Installed: a VM start asks the bucket nothing, not even latest.json,
    // and needs no network at all.
    requests = []
    expect(await ensureVmImage(at(dir))).toBe('installed')
    expect(await ensureVmImage(at(dir, { base: offline }))).toBe('installed')
    expect(requests).toEqual([])
  })

  test('an image without the macOS guest agent still installs and runs Linux VMs', async () => {
    bucket = new Map()
    const arm = Object.fromEntries(
      Object.keys(VM_PLATFORMS['darwin-arm64']).map((role) => [
        role,
        Buffer.from(`${role} arm bytes `.repeat(1000)),
      ]),
    )
    const dir = await mkdtemp(join(root, 'bucket-'))
    const files = await publishGuest(dir, {
      version: V1,
      key,
      contents: { 'darwin-arm64': arm },
      edit: (m) => void delete m.platforms['darwin-arm64']!.agent,
    })
    bucket = files
    setLatest(bucket, V1)
    const config = await configDir()
    const o = at(config, { platform: 'darwin-arm64' })
    expect(await ensureVmImage(o)).toBe('downloaded')
    expect(releaseImageInstalled(config, 'darwin-arm64', o)).toBe(true)
    expect(existsSync(vmImagePaths(config).agent)).toBe(false)
    expect((await readFile(vmImagePaths(config).vz)).equals(arm.vz!)).toBe(true)
    expect(await ensureVmImage({ ...o, base: offline })).toBe('installed')
  })

  test('works offline when cached: --vm gets the installed image with no network', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    const { host, vmUnavailable } = await prepareVm(dir, {
      want: true,
      base: offline,
      platform,
      publicKeys: key.publicKeys,
      backendReady: () => true,
    })
    expect(vmUnavailable).toBeUndefined()
    expect(host.vm).toMatchObject({
      kernel: vmImagePaths(dir).kernel,
      rootfs: vmImagePaths(dir).rootfs,
    })
  })

  test('a file whose sha256 is not the manifest one is refused and nothing is installed', async () => {
    bucket = new Map()
    // Same unpacked bytes and size, different gzip stream: only the signed
    // sha256 can tell.
    await publish(V1, {
      tamper: async (dir) => {
        const m = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
        await writeFile(
          join(dir, m.platforms[platform].rootfs.file),
          sameBytesOtherStream(contents.rootfs!),
        )
      },
    })
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /refusing .*rootfs\.ext4\.gz: sha256/,
    )
    expect(existsSync(vmImagePaths(dir).rootfs)).toBe(false)
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
  })

  test('different unpacked bytes are refused too (the gunzipped file is checked as well)', async () => {
    bucket = new Map()
    await publish(V1, {
      edit: (m) => {
        m.platforms[platform]!.kernel.unpacked.sha256 = '0'.repeat(64)
      },
    })
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /refusing .*unpacked sha256/,
    )
    expect(existsSync(vmImagePaths(dir).kernel)).toBe(false)
  })

  test('a signed manifest served as another version is refused', async () => {
    bucket = new Map()
    await publish(V1)
    // V1's manifest and signatures, put where V2's go.
    for (const name of ['manifest.json', ...Object.values(GUEST_SIGNATURES)])
      bucket.set(`${V2}/${name}`, bucket.get(`${V1}/${name}`)!)
    setLatest(bucket, V2)
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      new RegExp(`it is for mirab-guest ${V1}, not ${V2}`),
    )
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
  })

  test('an image for another guest protocol, or a newer mirab, is refused when none is installed', async () => {
    bucket = new Map()
    await publish(V1, { edit: (m) => void (m.protocol = GUEST_PROTOCOL + 1) })
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /speaks protocol \d+, this mirab speaks \d+; update mirab, or name a mirab-guest version it can run/,
    )
    await publish(V1, { edit: (m) => void (m.min_mirab = '99.0.0') })
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      new RegExp(
        `needs mirab 99\\.0\\.0 or newer, this is mirab ${MIRAB_BASE_VERSION.replaceAll('.', '\\.')}`,
      ),
    )
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
  })

  test("an image a mirab release installed before mirab-guest is not this image: it's replaced", async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    const paths = vmImagePaths(dir)
    const record = JSON.parse(await readFile(paths.record, 'utf8'))
    // What 0.2.3 canaries installed: their own release, no name or key.
    await writeFile(
      paths.record,
      JSON.stringify({
        source: 'release',
        version: '0.2.3-canary-abc1234',
        platform,
        protocol: GUEST_PROTOCOL,
        commit: 'c',
        manifest: record.manifest,
        files: record.files,
      }),
    )
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(false)
    expect(await ensureVmImage(at(dir))).toBe('downloaded')
  })

  test('a hand-built image (bun run vm:image) is never overwritten', async () => {
    const dir = await configDir()
    await mkdir(join(dir, 'vm'), { recursive: true })
    await writeFile(vmImagePaths(dir).record, '{"protocol":2,"commit":"x"}')
    requests = []
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('local')
    expect(requests).toEqual([])
  })
})

describe('the manifest is signed post-quantum: LMS and ML-DSA-87, both required', () => {
  const SIGS = Object.values(GUEST_SIGNATURES)
  /** Nothing of the image is in <config dir>/vm, and only the manifest and
   *  its two signatures were fetched: no file before both verified. */
  const nothingInstalled = async (dir: string, version: string) => {
    expect(
      existsSync(vmImagePaths(dir).dir) ? await installedFiles(dir) : [],
    ).toEqual([])
    expect(requests).toEqual([
      POINTER,
      `${version}/manifest.json`,
      ...SIGS.map((n) => `${version}/${n}`),
    ])
  }
  /** Replace one signature file in a published version's dir. */
  const writeSig = (
    dir: string,
    kind: keyof typeof GUEST_SIGNATURES,
    text: string,
  ) => writeFile(join(dir, GUEST_SIGNATURES[kind]), text)

  test('a manifest changed after it was signed is refused, and nothing is installed', async () => {
    bucket = new Map()
    // Whoever controls the bucket swaps the rootfs and rewrites its entry,
    // keeping the old signatures.
    await publish(V1, {
      tamper: async (dir) => {
        const m = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
        m.platforms[platform].rootfs.sha256 = 'f'.repeat(64)
        await writeFile(
          join(dir, 'manifest.json'),
          JSON.stringify(m, null, 2) + '\n',
        )
      },
    })
    const dir = await configDir()
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /refusing the VM image manifest .*manifest\.json: its LMS signature does not verify with this mirab's key/,
    )
    await nothingInstalled(dir, V1)
  })

  test('either signature missing, or made by another key, refuses: one valid signature is never enough', async () => {
    const other = throwawayKeys()
    const dir = await configDir()
    for (const [what, tamper, why] of [
      [
        'no LMS signature',
        (d: string) => rm(join(d, GUEST_SIGNATURES.lms)),
        /it has no LMS signature/,
      ],
      [
        'no ML-DSA-87 signature',
        (d: string) => rm(join(d, GUEST_SIGNATURES.mldsa87)),
        /it has no ML-DSA-87 signature/,
      ],
      [
        'neither',
        async (d: string) => {
          for (const n of SIGS) await rm(join(d, n))
        },
        /it has no LMS signature/,
      ],
      [
        'the LMS signature by another key, ML-DSA-87 by ours',
        async (d: string) =>
          writeSig(
            d,
            'lms',
            other.sign(await readFile(join(d, 'manifest.json'))).lms,
          ),
        /its LMS signature does not verify/,
      ],
      [
        'the ML-DSA-87 signature by another key, LMS by ours',
        async (d: string) =>
          writeSig(
            d,
            'mldsa87',
            other.sign(await readFile(join(d, 'manifest.json'))).mldsa87,
          ),
        /its ML-DSA-87 signature does not verify/,
      ],
      [
        'the ML-DSA-87 signature of another manifest (ours), LMS right',
        (d: string) =>
          writeSig(d, 'mldsa87', key.sign(Buffer.from('{}\n')).mldsa87),
        /its ML-DSA-87 signature does not verify/,
      ],
    ] as const) {
      bucket = new Map()
      await publish(V1, {
        tamper: (d) => Promise.resolve(tamper(d)).then(() => {}),
      })
      requests = []
      await expect(ensureVmImage(at(dir)), what).rejects.toThrow(why)
      await nothingInstalled(dir, V1)
    }
    // Both by another key.
    bucket = new Map()
    await publish(V1, { signWith: other })
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /its LMS signature does not verify/,
    )
    await nothingInstalled(dir, V1)
    // The keys in mirab's source refuse the stand-in's signatures too.
    await publish(V1)
    requests = []
    await expect(
      ensureVmImage(at(dir, { publicKeys: GUEST_PUBLIC_KEYS })),
    ).rejects.toThrow(/refusing the VM image manifest/)
    await nothingInstalled(dir, V1)
    // And with both of ours: it installs.
    expect(await ensureVmImage(at(dir))).toBe('downloaded')
  })

  test('a malformed signature is refused', async () => {
    const dir = await configDir()
    for (const kind of ['lms', 'mldsa87'] as const)
      for (const text of ['', 'not base64 at all', 'AAAA\n', 'AAAA\n\n']) {
        bucket = new Map()
        await publish(V1, { tamper: (d) => writeSig(d, kind, text) })
        requests = []
        await expect(ensureVmImage(at(dir))).rejects.toThrow(
          kind === 'lms' ? /its LMS signature/ : /its ML-DSA-87 signature/,
        )
        await nothingInstalled(dir, V1)
      }
  })

  test('the signatures are checked before any field is read: a signed manifest that is not JSON is malformed, an unsigned one is refused for its signature', async () => {
    const dir = await configDir()
    // Not JSON at all, and not signed by us: the signature is what refuses.
    bucket = new Map()
    await publish(V1, {
      tamper: (d) => writeFile(join(d, 'manifest.json'), 'not json'),
    })
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /its LMS signature does not verify/,
    )
    await nothingInstalled(dir, V1)
    // Not JSON, but signed with both keys: only then is it read, and refused
    // as malformed.
    bucket = new Map()
    await publish(V1, {
      tamper: async (d) => {
        await writeFile(join(d, 'manifest.json'), 'not json')
        const sigs = key.sign(Buffer.from('not json'))
        for (const kind of ['lms', 'mldsa87'] as const)
          await writeSig(d, kind, sigs[kind])
      },
    })
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(/is malformed/)
  })

  test('an installed image is trusted only under the keys it verified with; one from the Ed25519 key is fetched again, once', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(true)
    // A mirab with rotated keys fetches again; it does not take the old one.
    expect(
      releaseImageInstalled(
        dir,
        platform,
        at(dir, { publicKeys: throwawayKeys().publicKeys }),
      ),
    ).toBe(false)
    // The record of an image installed under the Ed25519 key (its `key`, the
    // fingerprint mirab 0.2.3 canaries wrote): not installed for this mirab.
    const record = vmImagePaths(dir).record
    const r = JSON.parse(await readFile(record, 'utf8'))
    r.key = '2526c0db9d7a53a89585f492ed0d7b8547c0d81a11a5e5512eaa207bd75518ab'
    await writeFile(record, JSON.stringify(r, null, 2) + '\n')
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(false)
    requests = []
    expect(await ensureVmImage(at(dir))).toBe('downloaded')
    expect(JSON.parse(await readFile(record, 'utf8')).key).toBe(
      guestKeysId(key.publicKeys),
    )
    // Once: from then on it is installed, offline.
    expect(await ensureVmImage(at(dir, { base: offline }))).toBe('installed')
  })

  test('the test signer and the verifier agree; keys of other sets or lengths are no keys', () => {
    const bytes = Buffer.from('{"a":1}\n')
    const sigs = key.sign(bytes)
    expect(sigs.lms).toMatch(/^[A-Za-z0-9+/]+={0,2}\n$/)
    expect(Buffer.from(sigs.lms, 'base64').length).toBe(
      4 + 4 + 24 + 51 * 24 + 4 + 10 * 24,
    )
    expect(Buffer.from(sigs.mldsa87, 'base64').length).toBe(4627)
    expect(verifyGuestSignatures(bytes, sigs, key.publicKeys)).toBeUndefined()
    expect(
      verifyGuestSignatures(Buffer.from('{"a":2}\n'), sigs, key.publicKeys),
    ).toMatch(/does not verify/)
    const lms = Buffer.from(key.publicKeys.lms, 'base64')
    const ml = Buffer.from(key.publicKeys.mldsa87, 'base64')
    const keysWith = (o: Partial<GuestPublicKeys>): GuestPublicKeys => ({
      ...key.publicKeys,
      ...o,
    })
    // SHA-256/256 LMS types (LMS_SHA256_M32_H5 / N32_W4), a W8 key, a short
    // ML-DSA key, empty keys: none is a mirab-guest key.
    const retyped = (lmsType: number, otsType: number) => {
      const b = Buffer.from(lms)
      b.writeUInt32BE(lmsType, 0)
      b.writeUInt32BE(otsType, 4)
      return b.toString('base64')
    }
    for (const bad of [
      keysWith({ lms: retyped(0x05, 0x03) }),
      keysWith({ lms: retyped(0x0a, 0x08) }),
      keysWith({ mldsa87: ml.subarray(1).toString('base64') }),
      keysWith({ lms: '' }),
      keysWith({ mldsa87: '' }),
      GUEST_PUBLIC_KEYS.lms
        ? keysWith({ lms: 'not base64' })
        : GUEST_PUBLIC_KEYS,
    ])
      expect(verifyGuestSignatures(bytes, sigs, bad)).toMatch(
        /no usable mirab-guest keys/,
      )
    expect(guestKeyFingerprints(key.publicKeys)).toEqual({
      lms: createHash('sha256').update(lms).digest('hex'),
      mldsa87: createHash('sha256').update(ml).digest('hex'),
    })
  })

  test("guest.yml's publish check: vm-release verify passes both signatures, and refuses either one missing or wrong", async () => {
    const work = await mkdtemp(join(root, 'verify-'))
    const dir = join(work, 'guest')
    await publishGuest(dir, {
      version: V1,
      key,
      contents: { [platform]: contents },
    })
    const keys = join(work, 'keys.json')
    await writeFile(keys, JSON.stringify(key.publicKeys))
    const manifest = join(dir, 'manifest.json')
    const verify = (...more: string[]) =>
      spawnSync(
        process.execPath,
        [resolve('scripts/vm-release.ts'), 'verify', manifest, ...more],
        { encoding: 'utf8' },
      )
    const ok = verify('--keys', keys)
    expect(ok.stderr).toBe('')
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain(
      `mirab-guest ${V1}: LMS and ML-DSA-87 both verify`,
    )
    expect((await checkSignedManifest(manifest, key.publicKeys)).version).toBe(
      V1,
    )
    // With the keys in mirab's source: refused (the stand-in signed it).
    expect(verify().status).toBe(1)
    for (const name of SIGS) {
      const saved = await readFile(join(dir, name))
      await rm(join(dir, name))
      const r = verify('--keys', keys)
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/has no (LMS|ML-DSA-87) signature/)
      await writeFile(join(dir, name), saved)
    }
    await rm(work, { recursive: true, force: true })
  })
})

describe('latest, compatibility and downgrades', () => {
  test('prepare (update) rolls forward to a newer latest; a VM start stays on the installed image offline', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    await publish(V2, { contents: bytesFor('two') })
    requests = []
    expect(await ensureVmImage(at(dir))).toBe('installed')
    expect(requests).toEqual([])
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('downloaded')
    expect(installedGuestVersion(dir)).toBe(V2)
    expect(
      (await readFile(vmImagePaths(dir).rootfs)).equals(
        bytesFor('two').rootfs!,
      ),
    ).toBe(true)
    // Already at latest: one small request, nothing downloaded.
    requests = []
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('installed')
    expect(requests).toEqual([POINTER])
  })

  test('latest out of reach: prepare keeps the installed image and says so', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    const lines: string[] = []
    expect(
      await ensureVmImage(
        at(dir, {
          update: true,
          base: offline,
          log: (l: string) => lines.push(l),
        }),
      ),
    ).toBe('installed')
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `could not check for a newer VM image .*; keeping the installed mirab-guest ${V1}`,
      ),
    )
  })

  test('latest this mirab cannot run: it keeps the installed image and says why', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    for (const edit of [
      (m: { protocol: number }) => void (m.protocol = GUEST_PROTOCOL + 1),
      (m: { min_mirab: string }) => void (m.min_mirab = '99.0.0'),
    ]) {
      await publish(V2, { edit: edit as never, contents: bytesFor('two') })
      const lines: string[] = []
      expect(
        await ensureVmImage(
          at(dir, { update: true, log: (l: string) => lines.push(l) }),
        ),
      ).toBe('installed')
      expect(lines.join('\n')).toMatch(
        new RegExp(
          `this mirab can't run mirab-guest ${V2}: .*; keeping the installed mirab-guest ${V1}`,
        ),
      )
      expect(installedGuestVersion(dir)).toBe(V1)
      expect(
        (await readFile(vmImagePaths(dir).rootfs)).equals(contents.rootfs!),
      ).toBe(true)
    }
  })

  test('latest pointing at an older version is refused; naming that version rolls back on purpose', async () => {
    bucket = new Map()
    await publish(V1)
    await publish(V3, { contents: bytesFor('three') })
    const dir = await configDir()
    await ensureVmImage(at(dir))
    expect(installedGuestVersion(dir)).toBe(V3)
    // Whoever controls the bucket points latest back at V1.
    setLatest(bucket, V1)
    const lines: string[] = []
    requests = []
    expect(
      await ensureVmImage(
        at(dir, { update: true, log: (l: string) => lines.push(l) }),
      ),
    ).toBe('installed')
    expect(requests).toEqual([POINTER])
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `refusing to downgrade the VM image: latest is mirab-guest ${V1}, older than the installed ${V3}`,
      ),
    )
    expect(installedGuestVersion(dir)).toBe(V3)
    // Asked for by name: installed, and latest.json is not read.
    requests = []
    expect(await ensureVmImage(at(dir, { version: V1 }))).toBe('downloaded')
    expect(requests[0]).toBe(`${V1}/manifest.json`)
    expect(requests).not.toContain(POINTER)
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(await ensureVmImage(at(dir, { version: V1, base: offline }))).toBe(
      'installed',
    )
  })

  test('a named version must be a mirab-guest version', async () => {
    const dir = await configDir()
    requests = []
    for (const version of ['0.2.3', 'v2026-12-02', 'v2026-12-03-1796225574'])
      await expect(ensureVmImage(at(dir, { version }))).rejects.toThrow(
        /is not a mirab-guest version/,
      )
    expect(requests).toEqual([])
  })
})

describe('floors: no pointer hands out an old signed image', () => {
  const OLD = versionAt(1_700_000_000)

  test('a fresh machine refuses a latest below the floor; naming it installs it on purpose', async () => {
    bucket = new Map()
    await publish(OLD)
    const dir = await configDir()
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      new RegExp(
        `refusing latest mirab-guest ${OLD}: it is older than this mirab's floor ${GUEST_FLOOR}`,
      ),
    )
    expect(requests).toEqual([POINTER])
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
    expect(await ensureVmImage(at(dir, { version: OLD }))).toBe('downloaded')
  })

  test("the release's stamped floor (guest_floor) raises it: latest below it is refused", async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await expect(ensureVmImage(at(dir, { floor: V2 }))).rejects.toThrow(
      /older than this mirab's floor/,
    )
    // With an image installed it keeps that one, and says why.
    await publish(V2, { contents: bytesFor('two') })
    await ensureVmImage(at(dir))
    setLatest(bucket, V1)
    const lines: string[] = []
    expect(
      await ensureVmImage(
        at(dir, { floor: V2, update: true, log: (l: string) => lines.push(l) }),
      ),
    ).toBe('installed')
    expect(lines.join('\n')).toMatch(/older than this mirab's floor/)
  })

  test('an install with a file missing still refuses a latest older than its record', async () => {
    bucket = new Map()
    await publish(V1)
    await publish(V3, { contents: bytesFor('three') })
    const dir = await configDir()
    await ensureVmImage(at(dir))
    await rm(vmImagePaths(dir).kernel)
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(false)
    setLatest(bucket, V1)
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      new RegExp(
        `refusing to downgrade the VM image: latest is mirab-guest ${V1}, older than the installed ${V3}`,
      ),
    )
    expect(requests).toEqual([POINTER])
    // Named: the repair to that version goes ahead.
    expect(await ensureVmImage(at(dir, { version: V3 }))).toBe('downloaded')
  })

  test('readStamp reads guest_floor; a malformed one damages the stamp', async () => {
    const { lib } = await packagedLayout(
      JSON.stringify({ version: '9.7.1', guest_floor: V2 }),
    )
    expect(readStamp(lib).guestFloor).toBe(V2)
    const bad = await packagedLayout(
      JSON.stringify({ version: '9.7.1', guest_floor: '0.2.3' }),
    )
    expect(readStamp(bad.lib).damaged).toMatch(/is malformed/)
  })
})

describe('per-protocol latest: a protocol bump leaves older mirabs an image', () => {
  test('after latest moves to a newer protocol, this mirab still installs the newest image for its own', async () => {
    bucket = new Map()
    await publish(V1)
    // A protocol bump: V2 speaks the next protocol; latest.json moves, this
    // protocol's pointer stays on V1.
    await publish(V2, {
      contents: bytesFor('two'),
      edit: (m) => void (m.protocol = GUEST_PROTOCOL + 1),
      latest: false,
    })
    setLatest(bucket, V2, GUEST_PROTOCOL + 1)
    bucket.set('latest.json', latestJson(V2))
    const dir = await configDir()
    requests = []
    expect(await ensureVmImage(at(dir))).toBe('downloaded')
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(requests[0]).toBe(POINTER)
    expect(requests).not.toContain('latest.json')
  })

  test("a protocol's minimum mirab never changes: a newer one is a new protocol", () => {
    // Bumping either without the other fails here on purpose (see
    // MIN_MIRAB_BY_PROTOCOL): an older mirab's pointer must never lead to an
    // image it can't run.
    expect(MIN_MIRAB_BY_PROTOCOL).toEqual({
      2: '0.2.3',
      3: '0.2.3',
      4: '0.2.3',
    })
    expect(GUEST_PROTOCOL).toBe(4)
  })
})

describe('more checks', () => {
  test('an old latest is installed but said to look frozen', async () => {
    bucket = new Map()
    await publish(V1, {
      edit: (m) =>
        void (m.published_at = new Date(
          Date.now() - 30 * 86_400_000,
        ).toISOString()),
    })
    const dir = await configDir()
    const lines: string[] = []
    expect(
      await ensureVmImage(at(dir, { log: (l: string) => lines.push(l) })),
    ).toBe('downloaded')
    expect(lines.join('\n')).toMatch(
      new RegExp(
        `latest mirab-guest ${V1} was published 30 days ago: it may be frozen`,
      ),
    )
  })

  test('a file that unpacks to more than the manifest says is stopped at its first extra byte', async () => {
    bucket = new Map()
    await publish(V1, {
      edit: (m) => {
        m.platforms[platform]!.rootfs.unpacked.size = 1000
      },
    })
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /rootfs\.ext4\.gz: it unpacks to more than the manifest's 1000 bytes/,
    )
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
  })

  test('a file that is mostly zeros (the base rootfs) is installed sparse: the same bytes, a fraction of the disk', async () => {
    bucket = new Map()
    // A 3 GiB rootfs holds a few hundred MB; here, 96 MiB holding two bits
    // of data far apart (APFS only leaves a hole for a long run of zeros),
    // ending in a hole, and then ending in data.
    const image = Buffer.alloc(96 * 1024 * 1024)
    image.write('a superblock', 1024)
    image.write('a file, far in', 64 * 1024 * 1024 + 123)
    for (const tail of [false, true]) {
      const rootfs = tail ? Buffer.concat([image, Buffer.from('end')]) : image
      await publish(tail ? V2 : V1, { contents: { ...contents, rootfs } })
      const dir = await configDir()
      expect(await ensureVmImage(at(dir))).toBe('downloaded')
      const path = vmImagePaths(dir).rootfs
      expect((await readFile(path)).equals(rootfs)).toBe(true)
      const st = statSync(path)
      expect(st.size).toBe(rootfs.length)
      expect(st.blocks * 512).toBeLessThan(rootfs.length / 4)
    }
  })

  test('components.json is in the signed manifest', async () => {
    const dir = await mkdtemp(join(root, 'comp-'))
    await writeFile(join(dir, 'components.json'), '{"a":1}\n')
    const files = await publishGuest(dir, {
      version: V1,
      key,
      contents: { [platform]: contents },
    })
    const m = JSON.parse(files.get(`${V1}/manifest.json`)!.toString())
    expect(m.components).toEqual({
      sha256: createHash('sha256').update('{"a":1}\n').digest('hex'),
      size: 8,
    })
  })

  test('image_info: what prepare would fetch and how big, before any image file is fetched', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    requests = []
    const before = await guestImageInfo(at(dir))
    expect(before).toMatchObject({
      version: V1,
      compatible: true,
      current: false,
      downloadBytes: Object.values(
        JSON.parse(bucket.get(`${V1}/manifest.json`)!.toString('utf8'))
          .platforms[platform] as Record<string, { file?: string }>,
      ).reduce((n, e) => n + (e.file ? bucket.get(e.file)!.length : 0), 0),
      diskBytes: Object.values(contents).reduce((n, b) => n + b.length, 0),
    })
    expect(
      requests.every(
        (r) =>
          r.endsWith('.json') ||
          Object.values(GUEST_SIGNATURES).some((n) => r.endsWith(n)),
      ),
    ).toBe(true)
    await ensureVmImage(at(dir))
    expect(await guestImageInfo(at(dir))).toMatchObject({
      version: V1,
      installed: V1,
      current: true,
    })
    // Latest needs a newer mirab and nothing is installed: not compatible.
    await publish(V2, { edit: (m) => void (m.min_mirab = '99.0.0') })
    const fresh = await configDir()
    expect(await guestImageInfo(at(fresh))).toMatchObject({
      version: V2,
      compatible: false,
      detail: expect.stringMatching(/needs mirab 99\.0\.0/),
    })
  })

  test('image_info with an image installed answers offline, from its record: nothing to download', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    const info = await guestImageInfo(at(dir, { base: offline }))
    expect(info).toMatchObject({
      version: V1,
      compatible: true,
      installed: V1,
      current: true,
      downloadBytes: 0,
      diskBytes: Object.values(contents).reduce((n, b) => n + b.length, 0),
    })
    expect(info.detail).toMatch(/could not check for a newer VM image/)
  })

  test("install <version> (guest.yml's boot job) leaves a config dir the live VM tests boot: vm on in isolation.json", async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    expect((await loadHostConfig(dir)).vm).toBeUndefined()
    expect(
      await installGuest(dir, V1, {
        base,
        platform,
        publicKeys: key.publicKeys,
        bundledVz: null,
        stampDamaged: null,
      }),
    ).toBe('downloaded')
    const host = await loadHostConfig(dir)
    expect(host.vm).toMatchObject({
      kernel: vmImagePaths(dir).kernel,
      rootfs: vmImagePaths(dir).rootfs,
    })
    // An owner's own vm block is kept.
    const own = await configDir()
    await writeFile(
      join(own, 'isolation.json'),
      JSON.stringify({ vm: { memory: 1024 }, floor: 'vm' }),
    )
    await installGuest(own, V1, {
      base,
      platform,
      publicKeys: key.publicKeys,
      bundledVz: null,
      stampDamaged: null,
    })
    expect(
      JSON.parse(await readFile(join(own, 'isolation.json'), 'utf8')),
    ).toEqual({
      vm: { memory: 1024 },
      floor: 'vm',
    })
  })

  test('check-latest refuses to move an existing pointer without its manifest and this commit', async () => {
    const dir = await mkdtemp(join(root, 'cl-'))
    const pointer = join(dir, 'latest.json')
    const cli = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [resolve('scripts/vm-release.ts'), 'check-latest', ...args],
        {
          encoding: 'utf8',
        },
      )
    // No pointer yet: the first publish needs neither.
    expect(cli(pointer, V2).status).toBe(0)
    await writeFile(pointer, latestJson(V1))
    for (const args of [
      [pointer, V2],
      [pointer, V2, '--commit', 'abc123'],
      [
        pointer,
        V2,
        '--manifest',
        join(dir, 'missing.json'),
        '--commit',
        'abc123',
      ],
    ]) {
      const r = cli(...args)
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/--manifest .* and --commit <sha> are required/)
    }
  })

  test("the first post-quantum publish: latest.json names an Ed25519-signed image; the protocol-4 version moves it on and gets its own pointer, and protocol 2's and 3's stay", async () => {
    // mirab-guest/ as it was before the post-quantum keys: latest.json and
    // protocol-2/latest.json name an image signed with the Ed25519 key
    // (manifest.json.sig), which no mirab from this source can check.
    const dir = await mkdtemp(join(root, 'p2-latest-'))
    const head = spawnSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).stdout.trim()
    const flat = (name: string) => ({
      file: `linux-x64/${name}.gz`,
      sha256: 'a'.repeat(64),
      size: 10,
      unpacked: { sha256: 'b'.repeat(64), size: 20 },
    })
    const old = Buffer.from(
      JSON.stringify(
        {
          name: 'mirab-guest',
          version: V1,
          protocol: 2,
          min_mirab: '0.2.3',
          commit: head,
          published_at: new Date().toISOString(),
          platforms: {
            'linux-x64': {
              kernel: flat('vmlinux'),
              rootfs: flat('rootfs.ext4'),
            },
          },
        },
        null,
        2,
      ) + '\n',
    )
    const ed = generateKeyPairSync('ed25519')
    const current = { manifest: old, signatures: {} }
    await mkdir(join(dir, V1), { recursive: true })
    await mkdir(join(dir, 'protocol-2'), { recursive: true })
    await mkdir(join(dir, 'protocol-3'), { recursive: true })
    await writeFile(join(dir, V1, 'manifest.json'), old)
    await writeFile(
      join(dir, V1, 'manifest.json.sig'),
      sign(null, old, ed.privateKey).toString('base64') + '\n',
    )
    await writeFile(join(dir, 'latest.json'), latestJson(V1))
    await writeFile(join(dir, 'protocol-2/latest.json'), latestJson(V1))
    await writeFile(join(dir, 'protocol-3/latest.json'), latestJson(V1))
    await writeFile(join(dir, 'keys.json'), JSON.stringify(key.publicKeys))

    // guest.yml's `latest` job for the new version: each of its pointers is
    // checked against what it names now (if anything), then written.
    const mine = `protocol-${GUEST_PROTOCOL}/latest.json`
    for (const pointer of [mine, 'latest.json']) {
      const path = join(dir, pointer)
      const was = existsSync(path)
        ? JSON.parse(await readFile(path, 'utf8')).version
        : undefined
      const r = spawnSync(
        process.execPath,
        [
          resolve('scripts/vm-release.ts'),
          'check-latest',
          path,
          V2,
          ...(was
            ? [
                '--manifest',
                join(dir, was, 'manifest.json'),
                '--commit',
                head,
                '--keys',
                join(dir, 'keys.json'),
              ]
            : []),
        ],
        { encoding: 'utf8' },
      )
      expect({ pointer, err: r.stderr, status: r.status }).toEqual({
        pointer,
        err: '',
        status: 0,
      })
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, latestJson(V2))
    }
    expect(
      (await readFile(join(dir, 'latest.json'))).equals(latestJson(V2)),
    ).toBe(true)
    expect((await readFile(join(dir, mine))).equals(latestJson(V2))).toBe(true)
    // What protocol-2 and protocol-3 mirabs follow is never touched.
    for (const p of ['protocol-2/latest.json', 'protocol-3/latest.json'])
      expect((await readFile(join(dir, p))).equals(latestJson(V1))).toBe(true)

    // The same rules hold across the protocols: only a descendant of the
    // commit latest named, only forward in time. A pre-post-quantum
    // manifest is read for its commit only.
    await checkLatestCommit(current, 'def456', () => true, key.publicKeys)
    await expect(
      checkLatestCommit(current, 'def456', () => false, key.publicKeys),
    ).rejects.toThrow(/is not an ancestor of def456/)
    expect(() => checkLatestMoves(latestJson(V2).toString(), V1)).toThrow(
      /never moves back/,
    )
    // A manifest that says it is protocol 4 or later must verify with both
    // keys: unsigned, or signed by other keys, it stops the move.
    const parsed = JSON.parse(old.toString('utf8'))
    const p4 = Buffer.from(JSON.stringify({ ...parsed, protocol: 4 }))
    await expect(
      checkLatestCommit(
        { manifest: p4, signatures: {} },
        head,
        () => true,
        key.publicKeys,
      ),
    ).rejects.toThrow(/does not verify \(it has no LMS signature/)
    await expect(
      checkLatestCommit(
        { manifest: p4, signatures: throwawayKeys().sign(p4) },
        head,
        () => true,
        key.publicKeys,
      ),
    ).rejects.toThrow(/does not verify/)
    // A manifest is read by its own protocol's schema, and only by one this
    // source has: a protocol it never knew, or a layered protocol with the
    // flat file paths, is refused.
    const signed = (m: object) => {
      const bytes = Buffer.from(JSON.stringify(m))
      return { manifest: bytes, signatures: key.sign(bytes) }
    }
    await expect(
      checkLatestCommit(
        signed({ ...parsed, protocol: 1 }),
        head,
        () => true,
        key.publicKeys,
      ),
    ).rejects.toThrow(/no schema for a guest protocol 1 manifest/)
    await expect(
      checkLatestCommit(
        signed({ ...parsed, protocol: 4 }),
        head,
        () => true,
        key.publicKeys,
      ),
    ).rejects.toThrow(/not under its sha256|layers/)
  })

  test("the release's floor is the protocol pointer's version, once both its signatures verify", async () => {
    bucket = new Map()
    expect(await verifiedLatest(base, key.publicKeys)).toBeUndefined()
    await publish(V2)
    expect(await verifiedLatest(base, key.publicKeys)).toBe(V2)
    await expect(
      verifiedLatest(base, throwawayKeys().publicKeys),
    ).rejects.toThrow(/does not verify/)
    // Only one of its signatures: refused.
    const saved = bucket.get(`${V2}/${GUEST_SIGNATURES.mldsa87}`)!
    bucket.delete(`${V2}/${GUEST_SIGNATURES.mldsa87}`)
    await expect(verifiedLatest(base, key.publicKeys)).rejects.toThrow(
      /no ML-DSA-87 signature/,
    )
    bucket.set(`${V2}/${GUEST_SIGNATURES.mldsa87}`, saved)
    // A pointer naming a version whose manifest names another: refused.
    for (const name of ['manifest.json', ...Object.values(GUEST_SIGNATURES)])
      bucket.set(`${V3}/${name}`, bucket.get(`${V2}/${name}`)!)
    setLatest(bucket, V3)
    await expect(verifiedLatest(base, key.publicKeys)).rejects.toThrow(
      /names another version/,
    )
  })

  test('latest moves only to a descendant of its commit', async () => {
    const dir = await mkdtemp(join(root, 'anc-'))
    const files = await publishGuest(dir, {
      version: V1,
      key,
      contents: { [platform]: contents },
    })
    const manifest = files.get(`${V1}/manifest.json`)!
    const current = {
      manifest,
      signatures: {
        lms: files.get(`${V1}/${GUEST_SIGNATURES.lms}`)!.toString(),
        mldsa87: files.get(`${V1}/${GUEST_SIGNATURES.mldsa87}`)!.toString(),
      },
    }
    await checkLatestCommit(current, 'abc123', () => false, key.publicKeys)
    await checkLatestCommit(current, 'def456', () => true, key.publicKeys)
    await expect(
      checkLatestCommit(current, 'def456', () => false, key.publicKeys),
    ).rejects.toThrow(/built from abc123, which is not an ancestor of def456/)
    await expect(
      checkLatestCommit(
        current,
        'def456',
        () => true,
        throwawayKeys().publicKeys,
      ),
    ).rejects.toThrow(/does not verify/)
  })
})

describe('mirab-guest versions', () => {
  test('v<MST date>-<epoch>: the date is the MST (UTC−7) calendar date of the epoch', () => {
    expect(guestVersion(new Date(1_796_225_574_000))).toBe(
      'v2026-12-02-1796225574',
    )
    // 06:59:59 UTC is still the day before in MST; 07:00:00 UTC is the next.
    expect(guestVersion(new Date('2026-12-03T06:59:59Z'))).toMatch(
      /^v2026-12-02-/,
    )
    expect(guestVersion(new Date('2026-12-03T07:00:00Z'))).toMatch(
      /^v2026-12-03-/,
    )
    // No daylight time: July is UTC−7 too.
    expect(guestVersion(new Date('2026-07-01T06:30:00Z'))).toMatch(
      /^v2026-06-30-/,
    )
    expect(guestVersionEpoch('v2026-12-02-1796225574')).toBe(1_796_225_574)
    for (const bad of [
      '2026-12-02-1796225574',
      'v2026-12-03-1796225574',
      'v2026-12-2-1796225574',
      'v2026-12-02-179622557',
    ])
      expect(guestVersionEpoch(bad)).toBeUndefined()
    // As text they sort by time.
    const vs = [V3, V1, V2]
    expect([...vs].sort()).toEqual([V1, V2, V3])
  })

  test('latest only moves forward', () => {
    expect(() => checkLatestMoves(undefined, V1)).not.toThrow()
    expect(() => checkLatestMoves(latestJson(V1).toString(), V2)).not.toThrow()
    expect(() => checkLatestMoves(latestJson(V2).toString(), V1)).toThrow(
      /latest never moves back/,
    )
    expect(() => checkLatestMoves(latestJson(V2).toString(), V2)).toThrow(
      /not newer/,
    )
    expect(() => checkLatestMoves(undefined, '0.2.3')).toThrow(
      /not a mirab-guest version/,
    )
  })
})

describe('no image can be fetched', () => {
  const containerHost: HostConfig = {
    container: {
      engine: 'docker',
      image: 'ubuntu:24.04',
      agent: '/a',
      memory: '2g',
      cpus: '2',
      pids: 512,
      egress: 'auto',
    },
  }
  const machine = (oci: boolean): Probes => ({
    platform: 'linux',
    vm: () => false,
    oci: () => oci,
    colima: () => ({ running: false, reason: 'off', fix: 'colima start' }),
    hostUser: () => ({ ok: false, reason: 'no', fix: 'no' }),
  })

  test('offline with nothing cached: a clear error with the fallback', async () => {
    const dir = await configDir()
    const { host, vmUnavailable } = await prepareVm(dir, {
      want: true,
      base: offline,
      platform,
      backendReady: () => true,
    })
    expect(host.vm).toBeUndefined()
    expect(vmUnavailable).toMatch(
      /could not fetch the VM image \(mirab-guest latest, .*\) .* connect and retry, build the image yourself \(docs\/VM\.md\), or use --isolation container\|host/,
    )
  })

  test('an embedding package can name the mirab-guest version to use', async () => {
    const dir = await configDir()
    const asked: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        asked.push(new URL(req.url).pathname)
        return new Response('no', { status: 404 })
      },
    })
    try {
      const { vmUnavailable } = await prepareVm(dir, {
        want: true,
        base: `http://localhost:${server.port}`,
        version: V2,
        platform,
        backendReady: () => true,
      })
      expect(asked).toEqual([`/${V2}/manifest.json`])
      expect(vmUnavailable).toContain(`mirab-guest ${V2} is not published`)
    } finally {
      server.stop(true)
    }
  })

  test('--isolation vm falls to the next tier, and says so', async () => {
    const dir = await configDir()
    const { vmUnavailable } = await prepareVm(dir, {
      want: true,
      base: offline,
      platform,
      backendReady: () => true,
    })
    const r = resolveForHost(
      containerHost,
      { flag: 'vm' },
      machine(true),
      vmUnavailable,
    )
    expect(r).toMatchObject({ level: 'container', source: 'flag' })
    expect(describeIsolation(r, 'oci')).toMatch(
      /isolation: container \(oci\), requested by flag \(vm image unavailable, fell back to container: could not fetch/,
    )
    expect(
      assertCanIsolate(containerHost, 'vm', machine(true), vmUnavailable),
    ).toMatchObject({ level: 'container' })
  })

  test('the fallback never reaches none, and keeps the floor', () => {
    expect(() =>
      resolveForHost({}, { flag: 'vm' }, machine(false), 'offline'),
    ).toThrow(/isolation "vm" is unavailable: offline; and no other tier/)
    expect(() =>
      resolveForHost(
        { ...containerHost, floor: 'vm' },
        { flag: 'vm' },
        machine(true),
        'offline',
      ),
    ).toThrow(/no other tier/)
  })

  test('without a fetch failure, an unavailable vm is still refused', () => {
    expect(() =>
      resolveForHost(containerHost, { flag: 'vm' }, machine(true)),
    ).toThrow(/isolation "vm" \(from flag\) is not available/)
  })
})

describe('mirab-vz ships with mirab on a Mac', () => {
  test('the bundled mirab-vz is used, and none is downloaded', async () => {
    const arm = Object.fromEntries(
      Object.keys(VM_PLATFORMS['darwin-arm64']).map((role) => [
        role,
        Buffer.from(`${role} arm vz test `.repeat(500)),
      ]),
    )
    const dir = await mkdtemp(join(root, 'bucket-'))
    bucket = await publishGuest(dir, {
      version: V1,
      key,
      contents: { 'darwin-arm64': arm },
    })
    setLatest(bucket, V1)
    const bundled = join(root, 'libexec-mirab-vz')
    await writeFile(bundled, '#!/bin/sh\n', { mode: 0o755 })
    const config = await configDir()
    requests = []
    const o = at(config, { platform: 'darwin-arm64', bundledVz: bundled })
    expect(await ensureVmImage(o)).toBe('downloaded')
    expect(requests.some((r) => r.includes('mirab-vz'))).toBe(false)
    expect(
      requests.some((r) => /^blobs\/[0-9a-f]{64}\/rootfs\.ext4\.gz$/.test(r)),
    ).toBe(true)
    const paths = vmImagePaths(config)
    expect(existsSync(paths.vz)).toBe(false)
    expect(existsSync(paths.kernel)).toBe(true)
    expect(releaseImageInstalled(config, 'darwin-arm64', o)).toBe(true)
    // Without a bundled helper the image is not complete: it would fetch one.
    expect(
      releaseImageInstalled(config, 'darwin-arm64', { ...o, bundledVz: null }),
    ).toBe(false)
    // isolation.json's default helper is the bundled one, even over a fetched one.
    await writeFile(paths.vz, 'an older download')
    expect(defaultVz(config, bundled)).toBe(bundled)
    expect(defaultVz(config, undefined)).toBe(paths.vz)
  })
})

/** A packaged mirab as scripts/package.sh lays it out: lib/src (this
 *  checkout's code, copied), lib/package.json, lib/release.json and
 *  libexec/mirab-vz. Under .tmp, so lib/src finds the checkout's
 *  node_modules. */
async function packagedLayout(stamp: string | undefined, vz = true) {
  const root = await mkdtemp(join(resolve('.tmp'), 'packaged-'))
  await mkdir(join(root, 'lib'), { recursive: true })
  await cp(resolve('src'), join(root, 'lib', 'src'), { recursive: true })
  await cp(resolve('package.json'), join(root, 'lib', 'package.json'))
  if (stamp !== undefined)
    await writeFile(join(root, 'lib', 'release.json'), stamp)
  await mkdir(join(root, 'libexec'), { recursive: true })
  if (vz)
    await writeFile(join(root, 'libexec', 'mirab-vz'), '#!/bin/sh\n', {
      mode: 0o755,
    })
  return { root, lib: join(root, 'lib') }
}

const run = (argv: string[]) => {
  const r = spawnSync(process.execPath, argv, { encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

describe('a packaged mirab reads its own stamp', () => {
  const release = '9.7.1-canary-abc1234'
  const guestKeys = guestKeyFingerprints(GUEST_PUBLIC_KEYS)
  const stamp = JSON.stringify({
    version: release,
    platform: 'darwin-arm64',
    commit: 'c',
    guest_keys: guestKeys,
  })

  test("the shipped image.ts is its release, stamps its guest keys and uses its own mirab-vz (release smoke's check)", async () => {
    const { lib } = await packagedLayout(stamp)
    const r = run([resolve('scripts/check-packaged.ts'), lib, release, '--vz'])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    const other = run([resolve('scripts/check-packaged.ts'), lib, '9.7.2'])
    expect(other.code).toBe(1)
    expect(other.err).toMatch(
      /MIRAB_RELEASE is 9\.7\.1-canary-abc1234, not 9\.7\.2/,
    )
    // An archive packaged without the keys' stamp is not a release.
    const bare = await packagedLayout(JSON.stringify({ version: release }))
    const unstamped = run([
      resolve('scripts/check-packaged.ts'),
      bare.lib,
      release,
    ])
    expect(unstamped.code).toBe(1)
    expect(unstamped.err).toMatch(/its stamp names guest keys null/)
  })

  test('readStamp: only a missing release.json means unpackaged', async () => {
    const { lib } = await packagedLayout(stamp)
    expect(readStamp(lib)).toEqual({
      packaged: true,
      release,
      guestKeys,
      bundledVz: join(lib, '..', 'libexec', 'mirab-vz'),
    })
    const bare = await packagedLayout(undefined)
    expect(readStamp(bare.lib)).toEqual({ packaged: false })
    expect(readStamp(undefined)).toEqual({ packaged: false })
    // A stamp with no guest keys (a local package.sh from before): not damaged.
    const local = await packagedLayout(JSON.stringify({ version: release }))
    expect(readStamp(local.lib)).toMatchObject({ packaged: true, release })
    expect(readStamp(local.lib).damaged).toBeUndefined()
  })

  test('a damaged stamp fails closed: it says why, and keeps its mirab-vz', async () => {
    const cases: [string, string, RegExp][] = [
      ['empty', '', /is malformed/],
      ['truncated', stamp.slice(0, 40), /is malformed/],
      ['not an object', '[]', /is malformed/],
      ['no version', JSON.stringify({ guest_keys: guestKeys }), /is malformed/],
      [
        'bad keys',
        JSON.stringify({
          version: release,
          guest_keys: { lms: 'x', mldsa87: 'y' },
        }),
        /is malformed/,
      ],
      [
        'one key only',
        JSON.stringify({
          version: release,
          guest_keys: { lms: guestKeys.lms },
        }),
        /is malformed/,
      ],
      [
        'a third key',
        JSON.stringify({
          version: release,
          guest_keys: { ...guestKeys, ed25519: 'c'.repeat(64) },
        }),
        /is malformed/,
      ],
      [
        'other keys',
        JSON.stringify({
          version: release,
          guest_keys: { lms: 'c'.repeat(64), mldsa87: guestKeys.mldsa87 },
        }),
        /names guest keys lms c{64} .*, but this mirab's source holds/,
      ],
      [
        'the Ed25519 key, from before',
        JSON.stringify({ version: release, guest_key: 'c'.repeat(64) }),
        /names an Ed25519 guest key/,
      ],
      [
        'the Ed25519 key beside ours',
        JSON.stringify({
          version: release,
          guest_keys: guestKeys,
          guest_key: 'c'.repeat(64),
        }),
        /names an Ed25519 guest key/,
      ],
    ]
    for (const [, text, why] of cases) {
      const { lib } = await packagedLayout(text)
      const got = readStamp(lib)
      expect(got.packaged).toBe(true)
      expect(got.release).toBeUndefined()
      expect(got.damaged).toMatch(why)
      expect(got.bundledVz).toBe(join(lib, '..', 'libexec', 'mirab-vz'))
    }
    if (process.getuid?.() !== 0) {
      const { lib } = await packagedLayout(stamp)
      await chmod(join(lib, 'release.json'), 0o000)
      expect(readStamp(lib)).toMatchObject({
        packaged: true,
        damaged: expect.stringMatching(/can't be read/),
      })
      await chmod(join(lib, 'release.json'), 0o644)
    }
  })

  test('a packaged mirab with a damaged stamp refuses every VM image, installed or not, and says why', async () => {
    const { lib } = await packagedLayout(stamp.slice(0, 40))
    const r = run([
      '-e',
      `const m = await import(${JSON.stringify(join(lib, 'src/isolation/image.ts'))})
       try {
         await m.ensureVmImage({ configDir: process.argv[1], base: 'http://127.0.0.1:9', platform: 'linux-x64' })
         console.log('accepted')
       } catch (e) { console.log(e.constructor.name + ': ' + e.message) }`,
      await configDir(),
    ])
    expect(r.out).toMatch(
      /VmImageError: refusing every VM image: this mirab's release stamp is damaged \(.*release\.json is malformed/,
    )
    // An image installed before the stamp was damaged is refused too.
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    const damaged = at(dir, { stampDamaged: 'release.json is malformed' })
    expect(releaseImageInstalled(dir, platform, damaged)).toBe(false)
    await expect(ensureVmImage(damaged)).rejects.toThrow(
      /refusing every VM image: this mirab's release stamp is damaged/,
    )
  })
})
