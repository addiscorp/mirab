// First VM use fetches the published guest image, mirab-guest. A stand-in
// bucket (Bun.serve) holds versions laid out exactly as guest.yml uploads
// them, the manifest written and signed by scripts/vm-release.ts's own
// functions with a throwaway key (scripts/fixtures/guest-bucket.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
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
  throwawayKey,
  versionAt,
  type GuestKey,
} from '../../scripts/fixtures/guest-bucket'
import {
  checkLatestCommit,
  checkLatestMoves,
  checkSignedManifest,
  installGuest,
  signGuestManifest,
  verifiedLatest,
} from '../../scripts/vm-release'
import {
  MIN_MIRAB_BY_PROTOCOL,
  GUEST_FLOOR,
  GUEST_PUBLIC_KEY,
  guestVersion,
  guestVersionEpoch,
  keyFingerprint,
  MIRAB_BASE_VERSION,
  verifyGuestSignature,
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

const key: GuestKey = throwawayKey()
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
  publicKey: key.publicPem,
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
    expect(requests.slice(0, 3)).toEqual([
      POINTER,
      `${V1}/manifest.json`,
      `${V1}/manifest.json.sig`,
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
      key: keyFingerprint(key.publicPem),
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
      publicKey: key.publicPem,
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
    // V1's manifest and signature, put where V2's go.
    for (const name of ['manifest.json', 'manifest.json.sig'])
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

describe('the manifest is signed (option B)', () => {
  /** Nothing of the image is in <config dir>/vm, and only the manifest and
   *  its signature were fetched: no file before the signature verified. */
  const nothingInstalled = async (dir: string, version: string) => {
    expect(
      existsSync(vmImagePaths(dir).dir) ? await installedFiles(dir) : [],
    ).toEqual([])
    expect(requests).toEqual([
      POINTER,
      `${version}/manifest.json`,
      `${version}/manifest.json.sig`,
    ])
  }

  test('a manifest changed after it was signed is refused, and nothing is installed', async () => {
    bucket = new Map()
    // Whoever controls the bucket swaps the rootfs and rewrites its entry,
    // keeping the old signature.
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
      /refusing the VM image manifest .*manifest\.json: its signature does not verify with this mirab's mirab-guest key/,
    )
    await nothingInstalled(dir, V1)
  })

  test('a manifest signed by another key is refused', async () => {
    bucket = new Map()
    await publish(V1, { signWith: throwawayKey() })
    const dir = await configDir()
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /its signature does not verify/,
    )
    await nothingInstalled(dir, V1)
    // The release key in mirab's source refuses the stand-in's signature too.
    await publish(V1)
    requests = []
    await expect(
      ensureVmImage(at(dir, { publicKey: GUEST_PUBLIC_KEY })),
    ).rejects.toThrow(/its signature does not verify/)
    await nothingInstalled(dir, V1)
  })

  test('a missing or malformed signature is refused', async () => {
    bucket = new Map()
    await publish(V1, {
      tamper: (dir) => rm(join(dir, 'manifest.json.sig')),
    })
    const dir = await configDir()
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /refusing the VM image manifest .*: it has no signature/,
    )
    await nothingInstalled(dir, V1)
    for (const sig of ['', 'not base64 at all', 'AAAA\n'])
      await publish(V1, {
        tamper: (d) => writeFile(join(d, 'manifest.json.sig'), sig),
      }).then(async () => {
        requests = []
        await expect(ensureVmImage(at(dir))).rejects.toThrow(
          /its signature does not verify/,
        )
        await nothingInstalled(dir, V1)
      })
  })

  test('an installed image is trusted only under the key it verified with', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir))
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(true)
    // A mirab with a rotated key fetches again; it does not take the old one.
    expect(
      releaseImageInstalled(
        dir,
        platform,
        at(dir, { publicKey: GUEST_PUBLIC_KEY }),
      ),
    ).toBe(false)
  })

  test('the signer and the verifier agree, and the signer takes only Ed25519', async () => {
    const bytes = Buffer.from('{"a":1}\n')
    const sig = signGuestManifest(bytes, key.privatePem)
    expect(sig).toMatch(/^[A-Za-z0-9+/]{86}==\n$/)
    expect(await verifyGuestSignature(bytes, sig, key.publicPem)).toBe(true)
    expect(
      await verifyGuestSignature(Buffer.from('{"a":2}\n'), sig, key.publicPem),
    ).toBe(false)
    expect(await verifyGuestSignature(bytes, sig, 'not a key')).toBe(false)
    const x = generateKeyPairSync('x25519').privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string
    expect(() => signGuestManifest(bytes, x)).toThrow(/not an Ed25519 key/)
  })

  test("guest.yml's dry run: a key made in .tmp signs, mirab's verifier checks it, the key is deleted", async () => {
    const work = await mkdtemp(join(root, 'sign-'))
    const pem = join(work, 'key.pem'),
      pub = join(work, 'key.pub.pem')
    // The secret's format: `openssl genpkey -algorithm ed25519`.
    const gen = spawnSync('openssl', [
      'genpkey',
      '-algorithm',
      'ed25519',
      '-out',
      pem,
    ])
    expect(gen.status).toBe(0)
    expect(
      spawnSync('openssl', ['pkey', '-in', pem, '-pubout', '-out', pub]).status,
    ).toBe(0)
    const dir = join(work, 'guest')
    await publishGuest(dir, {
      version: V1,
      key,
      contents: { [platform]: contents },
    })
    const manifest = join(dir, 'manifest.json')
    const cli = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [resolve('scripts/vm-release.ts'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, MIRAB_GUEST_SIGNING_KEY: '', ...env },
      })
    const signed = cli(['sign', manifest, '--public-key', pub], {
      MIRAB_GUEST_SIGNING_KEY: await readFile(pem, 'utf8'),
    })
    expect(signed.stderr).toBe('')
    expect(signed.status).toBe(0)
    expect(signed.stdout).toContain(`signed mirab-guest ${V1}`)
    expect(
      (await checkSignedManifest(manifest, await readFile(pub, 'utf8')))
        .version,
    ).toBe(V1)
    // Signed with a key that isn't the one mirab holds: the publish step stops.
    const wrong = cli(['sign', manifest], {
      MIRAB_GUEST_SIGNING_KEY: await readFile(pem, 'utf8'),
    })
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toMatch(/does not verify with the mirab-guest key/)
    const none = cli(['sign', manifest])
    expect(none.status).toBe(1)
    expect(none.stderr).toMatch(/Needs Sami: MIRAB_GUEST_SIGNING_KEY/)
    await rm(work, { recursive: true, force: true })
    expect(existsSync(pem)).toBe(false)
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
    expect(MIN_MIRAB_BY_PROTOCOL).toEqual({ 2: '0.2.3', 3: '0.2.3' })
    expect(GUEST_PROTOCOL).toBe(3)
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
      requests.every((r) => r.endsWith('.json') || r.endsWith('.sig')),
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
        publicKey: key.publicPem,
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
      publicKey: key.publicPem,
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

  test("the first layered publish: latest.json names a signed protocol-2 image; the protocol-3 version moves it on and gets its own pointer, and protocol 2's stays", async () => {
    // mirab-guest/ as it was when the first protocol-3 version was
    // published: latest.json and protocol-2/latest.json both name the last
    // one-rootfs image, whose manifest lists its files flat
    // (`<platform>/<name>.gz`), as guest.yml then wrote it.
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
    const current = {
      manifest: old,
      signature: signGuestManifest(old, key.privatePem),
    }
    await mkdir(join(dir, V1), { recursive: true })
    await mkdir(join(dir, 'protocol-2'), { recursive: true })
    await writeFile(join(dir, V1, 'manifest.json'), old)
    await writeFile(join(dir, V1, 'manifest.json.sig'), current.signature)
    await writeFile(join(dir, 'latest.json'), latestJson(V1))
    await writeFile(join(dir, 'protocol-2/latest.json'), latestJson(V1))
    await writeFile(join(dir, 'key.pem'), key.publicPem)

    // guest.yml's `latest` job for the new version: each of its pointers is
    // checked against what it names now (if anything), then written.
    for (const pointer of ['protocol-3/latest.json', 'latest.json']) {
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
                '--public-key',
                join(dir, 'key.pem'),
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
    expect(
      (await readFile(join(dir, 'protocol-3/latest.json'))).equals(
        latestJson(V2),
      ),
    ).toBe(true)
    // What protocol-2 mirabs follow is never touched.
    expect(
      (await readFile(join(dir, 'protocol-2/latest.json'))).equals(
        latestJson(V1),
      ),
    ).toBe(true)

    // The same rules hold across the protocols: only a descendant of the
    // commit latest named, only from a manifest this key signed, only
    // forward in time.
    await checkLatestCommit(current, 'def456', () => true, key.publicPem)
    await expect(
      checkLatestCommit(current, 'def456', () => false, key.publicPem),
    ).rejects.toThrow(/is not an ancestor of def456/)
    await expect(
      checkLatestCommit(
        {
          ...current,
          signature: signGuestManifest(old, throwawayKey().privatePem),
        },
        head,
        () => true,
        key.publicPem,
      ),
    ).rejects.toThrow(/does not verify/)
    expect(() => checkLatestMoves(latestJson(V2).toString(), V1)).toThrow(
      /never moves back/,
    )
    // A manifest is read by its own protocol's schema, and only by one this
    // source has: a protocol-2 manifest with protocol-3's file paths, or a
    // protocol it never knew, is refused.
    const signed = (m: object) => {
      const bytes = Buffer.from(JSON.stringify(m))
      return {
        manifest: bytes,
        signature: signGuestManifest(bytes, key.privatePem),
      }
    }
    const parsed = JSON.parse(old.toString('utf8'))
    await expect(
      checkLatestCommit(
        signed({ ...parsed, protocol: 1 }),
        head,
        () => true,
        key.publicPem,
      ),
    ).rejects.toThrow(/no schema for a guest protocol 1 manifest/)
    await expect(
      checkLatestCommit(
        signed({ ...parsed, protocol: 3 }),
        head,
        () => true,
        key.publicPem,
      ),
    ).rejects.toThrow(/not under its sha256|layers/)
  })

  test("the release's floor is the protocol pointer's version, once its signature verifies", async () => {
    bucket = new Map()
    expect(await verifiedLatest(base, key.publicPem)).toBeUndefined()
    await publish(V2)
    expect(await verifiedLatest(base, key.publicPem)).toBe(V2)
    await expect(
      verifiedLatest(base, throwawayKey().publicPem),
    ).rejects.toThrow(/does not verify/)
    // A pointer naming a version whose manifest names another: refused.
    bucket.set(`${V3}/manifest.json`, bucket.get(`${V2}/manifest.json`)!)
    bucket.set(
      `${V3}/manifest.json.sig`,
      bucket.get(`${V2}/manifest.json.sig`)!,
    )
    setLatest(bucket, V3)
    await expect(verifiedLatest(base, key.publicPem)).rejects.toThrow(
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
    const current = {
      manifest: files.get(`${V1}/manifest.json`)!,
      signature: files.get(`${V1}/manifest.json.sig`)!.toString(),
    }
    await checkLatestCommit(current, 'abc123', () => false, key.publicPem)
    await checkLatestCommit(current, 'def456', () => true, key.publicPem)
    await expect(
      checkLatestCommit(current, 'def456', () => false, key.publicPem),
    ).rejects.toThrow(/built from abc123, which is not an ancestor of def456/)
    await expect(
      checkLatestCommit(
        current,
        'def456',
        () => true,
        throwawayKey().publicPem,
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
  const guestKey = keyFingerprint(GUEST_PUBLIC_KEY)
  const stamp = JSON.stringify({
    version: release,
    platform: 'darwin-arm64',
    commit: 'c',
    guest_key: guestKey,
  })

  test("the shipped image.ts is its release, stamps its guest key and uses its own mirab-vz (release smoke's check)", async () => {
    const { lib } = await packagedLayout(stamp)
    const r = run([resolve('scripts/check-packaged.ts'), lib, release, '--vz'])
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    const other = run([resolve('scripts/check-packaged.ts'), lib, '9.7.2'])
    expect(other.code).toBe(1)
    expect(other.err).toMatch(
      /MIRAB_RELEASE is 9\.7\.1-canary-abc1234, not 9\.7\.2/,
    )
    // An archive packaged without the key's stamp is not a release.
    const bare = await packagedLayout(JSON.stringify({ version: release }))
    const unstamped = run([
      resolve('scripts/check-packaged.ts'),
      bare.lib,
      release,
    ])
    expect(unstamped.code).toBe(1)
    expect(unstamped.err).toMatch(/its stamp names guest key none/)
  })

  test('readStamp: only a missing release.json means unpackaged', async () => {
    const { lib } = await packagedLayout(stamp)
    expect(readStamp(lib)).toEqual({
      packaged: true,
      release,
      guestKey,
      bundledVz: join(lib, '..', 'libexec', 'mirab-vz'),
    })
    const bare = await packagedLayout(undefined)
    expect(readStamp(bare.lib)).toEqual({ packaged: false })
    expect(readStamp(undefined)).toEqual({ packaged: false })
    // A stamp with no guest key (a local package.sh from before): not damaged.
    const local = await packagedLayout(JSON.stringify({ version: release }))
    expect(readStamp(local.lib)).toMatchObject({ packaged: true, release })
    expect(readStamp(local.lib).damaged).toBeUndefined()
  })

  test('a damaged stamp fails closed: it says why, and keeps its mirab-vz', async () => {
    const cases: [string, string, RegExp][] = [
      ['empty', '', /is malformed/],
      ['truncated', stamp.slice(0, 40), /is malformed/],
      ['not an object', '[]', /is malformed/],
      ['no version', JSON.stringify({ guest_key: guestKey }), /is malformed/],
      [
        'bad key',
        JSON.stringify({ version: release, guest_key: 'x' }),
        /is malformed/,
      ],
      [
        'another key',
        JSON.stringify({ version: release, guest_key: 'c'.repeat(64) }),
        /names guest key c{64}, but this mirab's source holds/,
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
