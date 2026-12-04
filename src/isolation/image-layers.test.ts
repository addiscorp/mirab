// mirab-guest is a base plus one layer per tool (APS 29 §1-2): a machine
// downloads only the files it lacks, keeps a file by the sha256 of its bytes,
// takes only the layers it is asked for, and switches versions with one
// rename that no running VM notices. Against a stand-in bucket laid out as
// guest.yml uploads it (scripts/fixtures/guest-bucket.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, statSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  publishGuest,
  setLatest,
  throwawayKeys,
  versionAt,
  type FixtureLayer,
} from '../../scripts/fixtures/guest-bucket'
import { guestKeysId, layerClosure } from './guest-image'
import {
  ensureVmImage,
  guestImageInfo,
  installedGuestVersion,
  releaseImageInstalled,
  VM_PLATFORMS,
  vmImagePaths,
  vmPlatform,
  type VmPlatform,
} from './image'
import { baseId } from '../images'
import { hostConfigSchema, refreshVm, vmStatus } from './index'
import {
  checkGuestProtocol,
  GUEST_PROTOCOL,
  GuestProtocolError,
  LEGACY_GUEST_PROTOCOL,
} from './session'

const platform: VmPlatform = vmPlatform() ?? 'linux-x64'
const roles = VM_PLATFORMS[platform] as Record<string, string>
const baseBytes = (tag: string) =>
  Object.fromEntries(
    Object.keys(roles).map((role) => [
      role,
      Buffer.from(`${role} of the base, ${tag} `.repeat(20_000)),
    ]),
  ) as Record<string, Buffer>
const layerBytes = (name: string, tag: string) =>
  Buffer.from(`hsqs the ${name} layer, ${tag} `.repeat(20_000))
/** bun, claude and codex (which runs on bun), each at `tag`. */
const layersAt = (tags: Record<string, string>): FixtureLayer[] =>
  ['bun', 'claude', 'codex'].map((name) => ({
    name,
    bytes: layerBytes(name, tags[name]!),
    version: tags[name]!,
    requires: name === 'codex' ? ['bun'] : [],
  }))
const ONE = { bun: '1.0.0', claude: '1.0.0', codex: '1.0.0' }

const key = throwawayKeys()
const V1 = versionAt(1_796_200_000),
  V2 = versionAt(1_796_286_400),
  V3 = versionAt(1_796_372_800)

let root: string
let bucket = new Map<string, Buffer>()
let requests: string[] = []
/** A path the bucket holds back until `release` is called. */
let gate: { path: string; reached: () => void; open: Promise<void> } | undefined
const server = Bun.serve({
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname.slice(1)
    requests.push(path)
    if (gate && path === gate.path) {
      gate.reached()
      await gate.open
    }
    const body = bucket.get(path)
    return body
      ? new Response(new Blob([new Uint8Array(body)]))
      : new Response('no', { status: 404 })
  },
})
const base = `http://127.0.0.1:${server.port}`
const offline = 'http://127.0.0.1:9'

/** Put a version on the bucket; blobs from earlier versions stay, as on R2. */
async function publish(
  version: string,
  o: {
    base?: string
    layers?: FixtureLayer[]
    edit?: Parameters<typeof publishGuest>[1]['edit']
    tamper?: (dir: string) => Promise<void>
    latest?: boolean
  } = {},
) {
  const dir = await mkdtemp(join(root, 'bucket-'))
  const files = await publishGuest(dir, {
    version,
    key,
    contents: { [platform]: baseBytes(o.base ?? 'one') },
    layers: { [platform]: o.layers ?? layersAt(ONE) },
    edit: o.edit,
    tamper: o.tamper,
  })
  for (const [k, v] of files) bucket.set(k, v)
  if (o.latest !== false) setLatest(bucket, version)
  return manifestOf(version)
}
const manifestOf = (version: string) =>
  JSON.parse(bucket.get(`${version}/manifest.json`)!.toString('utf8'))
    .platforms[platform] as Record<string, { file: string; size: number }> & {
    layers: { name: string; file: string; size: number }[]
  }
const layerOf = (version: string, name: string) =>
  manifestOf(version).layers.find((l) => l.name === name)!
const blobs = () => requests.filter((r) => r.startsWith('blobs/'))

const configDir = async () => {
  await mkdir(join(root, 'config'), { recursive: true })
  return mkdtemp(join(root, 'config', 'c-'))
}
const at = (configDir: string, more: object = {}) => ({
  configDir,
  base,
  platform,
  publicKeys: key.publicKeys,
  bundledVz: null,
  stampDamaged: null,
  ...more,
})
/** What a VM start reads: every path of the installed image, and its bytes. */
const snapshot = async (dir: string) => {
  const p = vmImagePaths(dir)
  const files = [
    ...Object.keys(roles).map((r) => p[r as 'kernel']),
    ...p.layers.map((l) => l.path),
  ]
  return {
    paths: p,
    files,
    bytes: await Promise.all(files.map((f) => readFile(f))),
    inodes: files.map((f) => statSync(f).ino),
  }
}

/** Every file in a config dir's store (store/<sha256>/<name>), by path. */
const stored = (vm: string) =>
  readdirSync(join(vm, 'store'))
    .flatMap((sha) =>
      readdirSync(join(vm, 'store', sha)).map((n) => join(vm, 'store', sha, n)),
    )
    .sort()

beforeAll(async () => {
  await mkdir(resolve('.tmp'), { recursive: true })
  root = await mkdtemp(resolve('.tmp/vm-layers-'))
})
afterAll(async () => {
  server.stop(true)
  await rm(root, { recursive: true, force: true })
})

describe('a version is a base plus one layer per tool', () => {
  test('the first install fetches the base and every layer; each layer is its own file, attached by name', async () => {
    bucket = new Map()
    const m = await publish(V1)
    const dir = await configDir()
    requests = []
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('downloaded')
    expect(blobs().sort()).toEqual(
      [
        ...Object.keys(roles).map((r) => m[r]!.file),
        ...m.layers.map((l) => l.file),
      ].sort(),
    )
    const paths = vmImagePaths(dir)
    expect(paths.layers.map((l) => l.name)).toEqual(['bun', 'claude', 'codex'])
    for (const l of paths.layers)
      expect((await readFile(l.path)).equals(layerBytes(l.name, '1.0.0'))).toBe(
        true,
      )
    // What a VM gets (isolation.json's defaults): the kernel, the rootfs and
    // the layers of the one installed version.
    expect(hostConfigSchema(dir).parse({ vm: {} }).vm).toMatchObject({
      kernel: paths.kernel,
      rootfs: paths.rootfs,
      layers: paths.layers,
    })
    // A kernel and rootfs of the owner's own get none of mirab's layers.
    expect(
      hostConfigSchema(dir).parse({ vm: { kernel: '/k', rootfs: '/r' } }).vm!
        .layers,
    ).toBeUndefined()
  })

  test('a new version that changes only the codex layer downloads only that layer; every other file is kept, not fetched again', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const before = await snapshot(dir)
    await publish(V2, { layers: layersAt({ ...ONE, codex: '2.0.0' }) })
    requests = []
    const lines: string[] = []
    expect(
      await ensureVmImage(
        at(dir, { update: true, log: (l: string) => lines.push(l) }),
      ),
    ).toBe('downloaded')
    expect(blobs()).toEqual([layerOf(V2, 'codex').file])
    expect(lines.join('\n')).toMatch(
      /downloading the VM image mirab-guest .*: codex \(.*\); \d+ files already installed/,
    )
    expect(installedGuestVersion(dir)).toBe(V2)
    const after = await snapshot(dir)
    const codex = after.paths.layers.find((l) => l.name === 'codex')!
    expect(
      (await readFile(codex.path)).equals(layerBytes('codex', '2.0.0')),
    ).toBe(true)
    // The base and the other layers are the very files V1 installed.
    for (const [i, f] of before.files.entries()) {
      if (f.endsWith('codex.sqfs')) continue
      expect(after.files).toContain(f)
      expect(statSync(f).ino).toBe(before.inodes[i]!)
    }
  })

  test('a layer already in the store is never fetched again, whichever version brought it: a rollback downloads nothing', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    await publish(V2, { layers: layersAt({ ...ONE, codex: '2.0.0' }) })
    await ensureVmImage(at(dir, { update: true }))
    requests = []
    // Back to V1 by name: its codex layer is still in the store.
    expect(await ensureVmImage(at(dir, { version: V1, update: true }))).toBe(
      'downloaded',
    )
    expect(blobs()).toEqual([])
    expect(installedGuestVersion(dir)).toBe(V1)
    const codex = vmImagePaths(dir).layers.find((l) => l.name === 'codex')!
    expect(
      (await readFile(codex.path)).equals(layerBytes('codex', '1.0.0')),
    ).toBe(true)
  })
})

describe('every layer is checked: the signed manifest, then its sha256', () => {
  test('a layer whose bytes are not the manifest ones is refused, and the installed version stays whole', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const before = await snapshot(dir)
    // V2's codex layer, served with other bytes of the same length.
    await publish(V2, {
      layers: layersAt({ ...ONE, codex: '2.0.0' }),
      tamper: async (d) => {
        const m = JSON.parse(await readFile(join(d, 'manifest.json'), 'utf8'))
        const codex = m.platforms[platform].layers.find(
          (l: { name: string }) => l.name === 'codex',
        )
        const bytes = await readFile(join(d, codex.file))
        bytes[bytes.length - 1]! ^= 1
        await writeFile(join(d, codex.file), bytes)
      },
    })
    await expect(ensureVmImage(at(dir, { update: true }))).rejects.toThrow(
      /refusing .*codex\.sqfs: sha256/,
    )
    expect(installedGuestVersion(dir)).toBe(V1)
    const after = await snapshot(dir)
    expect(after.files).toEqual(before.files)
    for (const [i, b] of after.bytes.entries())
      expect(b.equals(before.bytes[i]!)).toBe(true)
    // Nothing of the refused download stays: no stage, no store file.
    const vm = vmImagePaths(dir).dir
    expect(readdirSync(vm).sort()).toEqual(['guest.json', 'store'])
    expect(stored(vm)).toEqual([...before.files].sort())
  })

  test('a layer entry changed after the manifest was signed is refused before any file is fetched', async () => {
    bucket = new Map()
    await publish(V1, {
      tamper: async (d) => {
        const path = join(d, 'manifest.json')
        const m = JSON.parse(await readFile(path, 'utf8'))
        m.platforms[platform].layers[2].requires = []
        await writeFile(path, JSON.stringify(m, null, 2) + '\n')
      },
    })
    const dir = await configDir()
    requests = []
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /its LMS signature does not verify/,
    )
    expect(blobs()).toEqual([])
    expect(existsSync(vmImagePaths(dir).record)).toBe(false)
  })

  test('a manifest whose layer is not under its own sha256, or needs a layer it does not list, is refused', async () => {
    bucket = new Map()
    await publish(V1, {
      edit: (m) => {
        const l = m.platforms[platform]!.layers[0]!
        l.file = `blobs/${'0'.repeat(64)}/bun.sqfs`
      },
    })
    const dir = await configDir()
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /is malformed: .*not under its sha256/s,
    )
    await publish(V1, {
      edit: (m) => void (m.platforms[platform]!.layers[2]!.requires = ['deno']),
    })
    await expect(ensureVmImage(at(dir))).rejects.toThrow(
      /is malformed: .*codex requires deno/s,
    )
  })
})

describe('only the layers asked for (`programs`)', () => {
  test('layerClosure: a program brings the layers it requires; a name that is no layer is ignored', () => {
    const layers = layersAt(ONE).map((l) => ({
      name: l.name,
      requires: l.requires!,
    }))
    const names = (p: string[]) => layerClosure(layers, p).map((l) => l.name)
    expect(names(['codex'])).toEqual(['bun', 'codex'])
    expect(names(['claude'])).toEqual(['claude'])
    expect(names(['sh', 'git'])).toEqual([])
  })

  test('prepare for codex alone fetches the base, bun and codex; a VM start for claude adds that layer to the installed version; an update keeps them all', async () => {
    bucket = new Map()
    const m = await publish(V1)
    const dir = await configDir()
    const sizeOf = (names: string[]) =>
      [
        ...Object.keys(roles).map((r) => m[r]!),
        ...m.layers.filter((l) => names.includes(l.name)),
      ].reduce((n, e) => n + e.size, 0)

    // image_info says so first, without fetching a file.
    requests = []
    const info = await guestImageInfo(at(dir, { programs: ['codex'] }))
    expect(blobs()).toEqual([])
    expect(info.downloadBytes).toBe(sizeOf(['bun', 'codex']))
    expect(
      info.files
        .filter((f) => f.kind === 'layer')
        .map((f) => [f.name, f.wanted, f.downloadBytes]),
    ).toEqual([
      ['bun', true, layerOf(V1, 'bun').size],
      ['claude', false, 0],
      ['codex', true, layerOf(V1, 'codex').size],
    ])
    // By default it is every layer.
    expect((await guestImageInfo(at(dir))).downloadBytes).toBe(
      sizeOf(['bun', 'claude', 'codex']),
    )

    expect(
      await ensureVmImage(at(dir, { update: true, programs: ['codex'] })),
    ).toBe('downloaded')
    expect(blobs()).not.toContain(layerOf(V1, 'claude').file)
    expect(blobs()).toContain(layerOf(V1, 'bun').file)
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual([
      'bun',
      'codex',
    ])
    expect(
      releaseImageInstalled(dir, platform, at(dir, { programs: ['codex'] })),
    ).toBe(true)
    expect(
      releaseImageInstalled(dir, platform, at(dir, { programs: ['claude'] })),
    ).toBe(false)
    // A VM whose program has its layer, or is no layer's (`sh`), starts
    // offline.
    for (const programs of [['codex'], ['sh'], undefined])
      expect(await ensureVmImage(at(dir, { base: offline, programs }))).toBe(
        'installed',
      )
    // Now nothing more to download for codex, and claude would cost its layer.
    expect(
      (await guestImageInfo(at(dir, { programs: ['codex'] }))).downloadBytes,
    ).toBe(0)
    expect(
      (await guestImageInfo(at(dir, { programs: ['claude'] }))).downloadBytes,
    ).toBe(layerOf(V1, 'claude').size)

    // A newer version is out. A VM start for claude adds claude's layer of
    // the version installed: it never moves the image forward.
    await publish(V2, {
      layers: layersAt({ bun: '1.0.0', claude: '2.0.0', codex: '2.0.0' }),
    })
    requests = []
    expect(await ensureVmImage(at(dir, { programs: ['claude'] }))).toBe(
      'downloaded',
    )
    expect(blobs()).toEqual([layerOf(V1, 'claude').file])
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual([
      'bun',
      'claude',
      'codex',
    ])

    // An update asked for codex alone still moves claude: it is installed,
    // and an update never takes a tool away. bun did not change: not fetched.
    requests = []
    expect(
      await ensureVmImage(at(dir, { update: true, programs: ['codex'] })),
    ).toBe('downloaded')
    expect(blobs().sort()).toEqual(
      [layerOf(V2, 'claude').file, layerOf(V2, 'codex').file].sort(),
    )
    expect(installedGuestVersion(dir)).toBe(V2)
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual([
      'bun',
      'claude',
      'codex',
    ])
  })

  test('a layer that is missing is not attached, and vmStatus stays truthful', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true, programs: ['claude'] }))
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual(['claude'])
    expect(
      await vmStatus(dir, {
        platform,
        publicKeys: key.publicKeys,
        backendReady: () => true,
        available: () => true,
      }),
    ).toEqual({ available: true })
  })
})

describe('a version switch is one rename, and never touches a running VM', () => {
  test('while a new version downloads, a VM starts on the old one without waiting; afterwards the old files are still there for it', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    // A VM that started on V1: these are the files it has attached.
    const v1 = await snapshot(dir)

    await publish(V2, {
      base: 'two',
      layers: layersAt({ ...ONE, codex: '2.0.0' }),
    })
    let reached = () => {}
    let release = () => {}
    const atGate = new Promise<void>((r) => (reached = r))
    gate = {
      path: layerOf(V2, 'codex').file,
      reached,
      open: new Promise<void>((r) => (release = r)),
    }
    try {
      const update = ensureVmImage(at(dir, { update: true }))
      await atGate
      // Mid-download (the base is fetched, codex is not): the record still
      // names V1, whole; no V1 file changed; and a VM start returns at once,
      // without waiting for the download or its lock.
      expect(installedGuestVersion(dir)).toBe(V1)
      const mid = await snapshot(dir)
      expect(mid.files).toEqual(v1.files)
      expect(mid.inodes).toEqual(v1.inodes)
      const started = Date.now()
      expect(await ensureVmImage(at(dir))).toBe('installed')
      expect(await ensureVmImage(at(dir, { programs: ['codex'] }))).toBe(
        'installed',
      )
      expect(Date.now() - started).toBeLessThan(2_000)
      release()
      expect(await update).toBe('downloaded')
    } finally {
      release()
      gate = undefined
    }

    // Switched: a VM starting now gets V2, all of it.
    expect(installedGuestVersion(dir)).toBe(V2)
    const v2 = await snapshot(dir)
    expect(v2.paths.rootfs).not.toBe(v1.paths.rootfs)
    expect(
      (await readFile(v2.paths.rootfs)).equals(baseBytes('two').rootfs!),
    ).toBe(true)
    // The VM on V1 is untouched: every file it attached is there, the same
    // file (inode) with the same bytes.
    for (const [i, f] of v1.files.entries()) {
      expect(statSync(f).ino).toBe(v1.inodes[i]!)
      expect((await readFile(f)).equals(v1.bytes[i]!)).toBe(true)
    }

    // Adding a layer to the version installed is no new generation: the
    // V1 files are still there afterwards.
    await rm(v2.paths.layers.find((l) => l.name === 'claude')!.path)
    expect(await ensureVmImage(at(dir, { programs: ['claude'] }))).toBe(
      'downloaded',
    )
    expect(installedGuestVersion(dir)).toBe(V2)
    for (const f of v1.files) expect(existsSync(f)).toBe(true)

    // They go with the install after next: only what V2 and V3 name stays.
    await publish(V3, {
      base: 'two',
      layers: layersAt({ ...ONE, codex: '3.0.0' }),
    })
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('downloaded')
    expect(existsSync(v1.paths.rootfs)).toBe(false)
    expect(existsSync(v1.paths.kernel)).toBe(false)
    for (const f of v2.files) expect(existsSync(f)).toBe(true)
    const v3 = await snapshot(dir)
    expect(stored(v3.paths.dir)).toEqual(
      [...new Set([...v2.files, ...v3.files])].sort(),
    )
  })
})

describe('an image installed before the layers (one rootfs, guest protocol 2)', () => {
  /** What mirab wrote before the layers (#121): flat files and their record. */
  async function legacyInstall(dir: string) {
    const vm = join(dir, 'vm')
    await mkdir(vm, { recursive: true })
    const flat: Record<string, string> = {
      kernel: 'vmlinux',
      rootfs: 'rootfs.ext4',
      vz: 'mirab-vz',
      agent: 'mirab-guest-agent-macos',
    }
    const files: Record<string, { sha256: string; size: number }> = {}
    for (const role of Object.keys(roles)) {
      const bytes = Buffer.from(`the old ${role} `.repeat(100))
      await writeFile(join(vm, flat[role]!), bytes)
      files[role] = { sha256: 'a'.repeat(64), size: bytes.length }
    }
    await writeFile(
      join(vm, 'image.json'),
      JSON.stringify({
        source: 'release',
        name: 'mirab-guest',
        version: versionAt(1_796_100_000),
        platform,
        protocol: LEGACY_GUEST_PROTOCOL,
        min_mirab: '0.2.3',
        commit: 'c',
        manifest: 'b'.repeat(64),
        key: guestKeysId(key.publicKeys),
        files,
      }),
    )
    return Object.keys(roles).map((r) => join(vm, flat[r]!))
  }

  test('it keeps booting, offline; prepare rolls it forward to a layered image, and its files stay until the install after', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    const old = await legacyInstall(dir)
    // Still an installed image: a VM starts on it with no network, from its
    // flat files, with no layers (its rootfs holds every tool).
    expect(releaseImageInstalled(dir, platform, at(dir))).toBe(true)
    expect(
      await ensureVmImage(at(dir, { base: offline, programs: ['codex'] })),
    ).toBe('installed')
    const paths = vmImagePaths(dir)
    expect(paths.rootfs).toBe(join(dir, 'vm', 'rootfs.ext4'))
    expect(paths.layers).toEqual([])
    // Its agent's handshake is accepted; one from before it, or after this
    // mirab, is not.
    for (const p of [LEGACY_GUEST_PROTOCOL, GUEST_PROTOCOL])
      expect(() =>
        checkGuestProtocol({ protocol: p, agent: '0.2.3' }, 'x'),
      ).not.toThrow()
    for (const p of [LEGACY_GUEST_PROTOCOL - 1, GUEST_PROTOCOL + 1])
      expect(() =>
        checkGuestProtocol({ protocol: p, agent: '0.2.3' }, 'x'),
      ).toThrow(GuestProtocolError)

    // prepare: the layered image, with every layer (the old rootfs had every
    // tool), even when one program is named.
    expect(
      await ensureVmImage(at(dir, { update: true, programs: ['codex'] })),
    ).toBe('downloaded')
    expect(installedGuestVersion(dir)).toBe(V1)
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual([
      'bun',
      'claude',
      'codex',
    ])
    // A VM that started on the old image a moment ago still finds its files.
    for (const f of old) expect(existsSync(f)).toBe(true)
    await publish(V2, { layers: layersAt({ ...ONE, codex: '2.0.0' }) })
    await ensureVmImage(at(dir, { update: true }))
    for (const f of old) expect(existsSync(f)).toBe(false)
  })
})

describe('layers go with the rootfs, however isolation.json names it', () => {
  test("mirab's flat names mean the installed image: its files today, with its layers", async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const paths = vmImagePaths(dir)
    // A `vm` block written when the image was flat files in vm/.
    const vm = hostConfigSchema(dir).parse({
      vm: {
        kernel: join(dir, 'vm', 'vmlinux'),
        rootfs: join(dir, 'vm', 'rootfs.ext4'),
      },
    }).vm!
    expect(vm.kernel).toBe(paths.kernel)
    expect(vm.rootfs).toBe(paths.rootfs)
    expect(vm.layers).toEqual(paths.layers)
    expect(vm.layers!.map((l) => l.name)).toEqual(['bun', 'claude', 'codex'])
  })

  test("another config dir that names this image's rootfs by path gets this image's layers", async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const paths = vmImagePaths(dir)
    const other = await configDir()
    const vm = hostConfigSchema(other).parse({
      vm: { kernel: paths.kernel, rootfs: paths.rootfs },
    }).vm!
    expect(vm.layers).toEqual(paths.layers)

    // A hand build (`bun run vm:image`: flat files, its own record listing
    // its layers), named from another config dir, as the Rust client's live
    // tests name it.
    const built = await configDir()
    await mkdir(join(built, 'vm', 'layers'), { recursive: true })
    const layers = [
      { name: 'bun', path: join(built, 'vm', 'layers', 'bun.sqfs') },
    ]
    await writeFile(
      join(built, 'vm', 'image.json'),
      JSON.stringify({ protocol: 3, commit: 'x', layers }),
    )
    expect(
      hostConfigSchema(other).parse({
        vm: {
          kernel: join(built, 'vm', 'vmlinux'),
          rootfs: join(built, 'vm', 'rootfs.ext4'),
        },
      }).vm!.layers,
    ).toEqual(layers)
    // A rootfs that is no image of mirab's gets none; `layers` names its own.
    expect(
      hostConfigSchema(other).parse({
        vm: { kernel: '/k', rootfs: '/somewhere/vm/rootfs.ext4' },
      }).vm!.layers,
    ).toBeUndefined()
    expect(
      hostConfigSchema(other).parse({
        vm: { kernel: '/k', rootfs: '/r', layers: [{ name: 'x', path: '/x' }] },
      }).vm!.layers,
    ).toEqual([{ name: 'x', path: '/x' }])
  })

  test('a config read just before an install lands is one version, whole: its rootfs with its own layers, never a rootfs with none', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const v1 = vmImagePaths(dir)
    // A VM start has read the record (the schema's defaults) ...
    const schema = hostConfigSchema(dir)
    // ... and before it parses isolation.json, a new base and new layers
    // are installed.
    await publish(V2, {
      base: 'two',
      layers: layersAt({ bun: '2.0.0', claude: '2.0.0', codex: '2.0.0' }),
    })
    await ensureVmImage(at(dir, { update: true }))
    const vm = schema.parse({ vm: {} }).vm!
    expect(vm.kernel).toBe(v1.kernel)
    expect(vm.rootfs).toBe(v1.rootfs)
    expect(vm.layers).toEqual(v1.layers)
    expect(vm.layers!.map((l) => l.name)).toEqual(['bun', 'claude', 'codex'])
    // The same through mirab's flat names.
    expect(
      schema.parse({ vm: { rootfs: join(dir, 'vm', 'rootfs.ext4') } }).vm!
        .layers,
    ).toEqual(v1.layers)

    // A store rootfs named by path that the record no longer names (the
    // base an update replaced): its layers are unknown, so it is refused,
    // not booted without tools. With `layers` named it is the owner's call.
    expect(() =>
      hostConfigSchema(dir).parse({
        vm: { kernel: v1.kernel, rootfs: v1.rootfs },
      }),
    ).toThrow(/the installed image no longer names .*tool layers are unknown/)
    expect(
      hostConfigSchema(dir).parse({
        vm: { kernel: v1.kernel, rootfs: v1.rootfs, layers: v1.layers },
      }).vm!.layers,
    ).toEqual(v1.layers)
  })

  test('a process that outlives updates asks again: refreshVm gives the files installed now', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    // What `mirab runner serve` holds from its start.
    const held = hostConfigSchema(dir).parse({ vm: {} }).vm!
    await publish(V2, {
      base: 'two',
      layers: layersAt({
        ...ONE,
        bun: '2.0.0',
        claude: '2.0.0',
        codex: '2.0.0',
      }),
    })
    await ensureVmImage(at(dir, { update: true }))
    await publish(V3, {
      base: 'three',
      layers: layersAt({ bun: '3.0.0', claude: '3.0.0', codex: '3.0.0' }),
    })
    await ensureVmImage(at(dir, { update: true }))
    // Two installs on, the files it named are gone: the base too, which a
    // runner image is keyed by (`baseId`, as `mirab runner serve` calls it).
    expect(existsSync(held.kernel)).toBe(false)
    await expect(baseId(held.rootfs)).rejects.toThrow(/ENOENT/)
    expect(await baseId(refreshVm(dir, held).rootfs)).toContain(
      vmImagePaths(dir).rootfs,
    )
    expect(refreshVm(dir, held).rootfs).toBe(vmImagePaths(dir).rootfs)
    expect(held.layers!.some((l) => existsSync(l.path))).toBe(false)
    const now = refreshVm(dir, { ...held, memoryMiB: 4096 })
    expect(now.memoryMiB).toBe(4096)
    expect(now.kernel).toBe(vmImagePaths(dir).kernel)
    expect(now.layers).toEqual(vmImagePaths(dir).layers)
    for (const f of [now.kernel, ...now.layers!.map((l) => l.path)])
      expect(existsSync(f)).toBe(true)
    // An owner's own kernel and layers are left as they are.
    const own = { ...held, kernel: '/k', layers: [{ name: 'x', path: '/x' }] }
    expect(refreshVm(dir, own)).toEqual(own)
  })
})

describe('prepare reads every installed file again', () => {
  const corrupt = async (path: string) => {
    const bytes = await readFile(path)
    bytes[bytes.length - 1]! ^= 1
    await chmod(path, 0o644)
    await writeFile(path, bytes)
  }

  test('store files are read-only; one that changed on disk (same size) is found by prepare, said, and fetched again, whatever `programs` says', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true }))
    const paths = vmImagePaths(dir)
    for (const f of [paths.rootfs, ...paths.layers.map((l) => l.path)])
      expect(statSync(f).mode & 0o222).toBe(0)
    const codex = paths.layers.find((l) => l.name === 'codex')!.path
    await corrupt(codex)
    await corrupt(paths.rootfs)
    // A VM start trusts sizes (as it always has): it does not read 700 MB.
    expect(await ensureVmImage(at(dir, { base: offline }))).toBe('installed')
    // prepare, already on the latest version, asked for claude only.
    requests = []
    const lines: string[] = []
    expect(
      await ensureVmImage(
        at(dir, {
          update: true,
          programs: ['claude'],
          log: (l: string) => lines.push(l),
        }),
      ),
    ).toBe('downloaded')
    expect(lines.join('\n')).toMatch(
      /the installed codex \(store\/.*codex\.sqfs\) is not the file that was installed/,
    )
    expect(lines.join('\n')).toMatch(/the installed rootfs /)
    expect(blobs().sort()).toEqual(
      [layerOf(V1, 'codex').file, manifestOf(V1).rootfs!.file].sort(),
    )
    expect((await readFile(codex)).equals(layerBytes('codex', '1.0.0'))).toBe(
      true,
    )
    expect(
      (await readFile(vmImagePaths(dir).rootfs)).equals(
        baseBytes('one').rootfs!,
      ),
    ).toBe(true)
    // Whole again: the next prepare downloads nothing.
    requests = []
    expect(await ensureVmImage(at(dir, { update: true }))).toBe('installed')
    expect(blobs()).toEqual([])
  })
})

describe('a version never changes', () => {
  test('adding a layer to an installed version whose published manifest is now another is refused', async () => {
    bucket = new Map()
    await publish(V1)
    const dir = await configDir()
    await ensureVmImage(at(dir, { update: true, programs: ['claude'] }))
    // The same version name, another signed manifest (a version republished).
    await publish(V1, { layers: layersAt({ ...ONE, codex: '9.9.9' }) })
    await expect(
      ensureVmImage(at(dir, { programs: ['codex'] })),
    ).rejects.toThrow(
      /is installed from another manifest .*a version never changes/,
    )
    expect(vmImagePaths(dir).layers.map((l) => l.name)).toEqual(['claude'])
  })

  test('a manifest file name is a plain name: never `..`, `.` or a hidden one', async () => {
    for (const name of ['..', '.', '.hidden.sqfs']) {
      bucket = new Map()
      await publish(V1, {
        edit: (m) => {
          const l = m.platforms[platform]!.layers[0]!
          l.file = `blobs/${l.sha256}/${name}`
        },
      })
      await expect(ensureVmImage(at(await configDir()))).rejects.toThrow(
        /is malformed/,
      )
    }
  })
})
