// How guest.yml decides what to build and publish (APS 29 §1-2): every file
// of mirab-guest has an input key, the sha256 of what it is built from, and
// a file whose key is the published latest's keeps that version's entry and
// bytes. So a new Codex gives a version that names one new file.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  guestManifestSchema,
  type GuestLayerEntry,
} from '../src/isolation/guest-image'
import {
  publishGuest,
  setLatest,
  throwawayKeys,
  versionAt,
} from './fixtures/guest-bucket'
import {
  helperInputKeys,
  inputKey,
  inputKeys,
  keptEntries,
  manifestFiles,
  mergeBuilds,
  publishedLatest,
  recipe,
  stageBlob,
  stageHelper,
  writeVmManifest,
  type PlatformEntries,
} from './vm-release'

const ROOT = resolve(import.meta.dir, '..')
let tmp: string
beforeAll(async () => {
  await mkdir(join(ROOT, '.tmp'), { recursive: true })
  tmp = await mkdtemp(join(ROOT, '.tmp', 'vm-release-'))
})
afterAll(() => rm(tmp, { recursive: true, force: true }))

/** A copy of everything the input keys read, to change one thing in. */
async function treeCopy() {
  const dir = await mkdtemp(join(tmp, 'tree-'))
  cpSync(join(ROOT, 'guest-agent'), join(dir, 'guest-agent'), {
    recursive: true,
    filter: (src) => !/\/(target|node_modules)(\/|$)/.test(src),
  })
  for (const f of [
    'scripts/build-vm-guest.sh',
    'scripts/build-vz-helper.sh',
    'src/isolation/guest-protocol.json',
    'vz/mirab-vz.swift',
    'vz/mirab-vz.entitlements',
  ]) {
    await mkdir(join(dir, f, '..'), { recursive: true })
    cpSync(join(ROOT, f), join(dir, f))
  }
  return dir
}
const edit = (dir: string, path: string, f: (s: string) => string) =>
  writeFileSync(join(dir, path), f(readFileSync(join(dir, path), 'utf8')))
/** Which of an architecture's keys differ between two trees. */
function changed(a: string, b: string, arch: 'x64' | 'arm64' = 'x64') {
  const x = inputKeys(arch, a),
    y = inputKeys(arch, b)
  return [
    ...(x.kernel !== y.kernel ? ['kernel'] : []),
    ...(x.rootfs !== y.rootfs ? ['rootfs'] : []),
    ...Object.keys(x.layers).filter((n) => x.layers[n] !== y.layers[n]),
  ]
}

describe('input keys: what each file of the guest is built from', () => {
  test('build-vm-guest.sh marks the commands that make each kind of file', () => {
    const script = readFileSync(join(ROOT, 'scripts/build-vm-guest.sh'), 'utf8')
    expect(recipe(script, 'kernel')).toContain('allnoconfig')
    expect(recipe(script, 'rootfs')).toContain('mke2fs')
    expect(recipe(script, 'rootfs')).toContain('build_image rootfs.Dockerfile')
    expect(recipe(script, 'layers')).toContain('mksquashfs')
    expect(recipe(script, 'common')).toContain('cargo build')
    // The tools that pack the images are pinned: Alpine by digest, each
    // tool by version, and no floating tag anywhere in the script.
    expect(recipe(script, 'pack')).toMatch(
      /alpine='alpine@sha256:[0-9a-f]{64}'/,
    )
    expect(recipe(script, 'pack')).toMatch(/squashfs-tools=\d[\w.]*-r\d+/)
    expect(recipe(script, 'pack')).toMatch(/e2fsprogs=\d[\w.]*-r\d+/)
    expect(script).not.toMatch(/alpine:[0-9a-z]/)
    expect(() => recipe(script, 'nothing')).toThrow(/no recipe block/)
    // A block is its commands: one more flag is another recipe.
    expect(recipe(script.replace('-comp zstd', '-comp xz'), 'layers')).not.toBe(
      recipe(script, 'layers'),
    )
  })

  test('the parts of a key cannot run together', () => {
    expect(inputKey(['ab', 'c'])).not.toBe(inputKey(['a', 'bc']))
    expect(inputKey(['a'])).toBe(inputKey([Buffer.from('a')]))
  })

  test("a tool's new lockfile changes its own layer's key and nothing else", async () => {
    const a = await treeCopy(),
      b = await treeCopy()
    expect(changed(a, b)).toEqual([])
    expect(Object.keys(inputKeys('x64', a).layers)).toEqual([
      'bun',
      'workerd',
      'claude',
      'codex',
    ])
    // What a Codex update changes (scripts/check-updates.ts): its
    // package.json and bun.lock, and its inventory entry.
    edit(b, 'guest-agent/tools/codex/bun.lock', (s) => s + '\n')
    expect(changed(a, b)).toEqual(['codex'])
    edit(b, 'guest-agent/tools/claude/package.json', (s) => s + '\n')
    expect(changed(a, b)).toEqual(['claude', 'codex'])
  })

  test('the base, the kernel and Bun each answer to their own inputs', async () => {
    const a = await treeCopy()
    const one = async (
      path: string,
      f: (s: string) => string = (s) => s + '\n',
    ) => {
      const b = await treeCopy()
      edit(b, path, f)
      return changed(a, b)
    }
    expect(await one('guest-agent/init-mirab.sh')).toEqual(['rootfs'])
    expect(await one('guest-agent/layers.sh')).toEqual(['rootfs'])
    expect(await one('guest-agent/src/main.rs')).toEqual(['rootfs'])
    expect(await one('guest-agent/rootfs.Dockerfile')).toEqual(['rootfs'])
    expect(await one('src/isolation/guest-protocol.json')).toEqual(['rootfs'])
    expect(await one('guest-agent/kernel-x86_64.config')).toEqual(['kernel'])
    // The other architecture's kernel config is not this one's input.
    expect(await one('guest-agent/kernel-arm64-vz.config')).toEqual([])
    // A new Bun: every layer that installs with it changes; workerd and the base do not.
    expect(
      await one('guest-agent/components.json', (s) => {
        const inv = JSON.parse(s)
        const bun = inv.components.find((c: { id: string }) => c.id === 'bun')
        bun.sha256.x64 = '0'.repeat(64)
        return JSON.stringify(inv, null, 2) + '\n'
      }),
    ).toEqual(['bun', 'claude', 'codex'])
    // A new workerd: only the workerd layer changes.
    expect(
      await one('guest-agent/components.json', (s) => {
        const inv = JSON.parse(s)
        const workerd = inv.components.find(
          (c: { id: string }) => c.id === 'workerd',
        )
        workerd.sha256.x64 = '0'.repeat(64)
        return JSON.stringify(inv, null, 2) + '\n'
      }),
    ).toEqual(['workerd'])
    // A new Ubuntu package list, or Node: the base alone.
    expect(
      await one('guest-agent/components.json', (s) => {
        const inv = JSON.parse(s)
        inv.components[0].packages.push('jq')
        return JSON.stringify(inv, null, 2) + '\n'
      }),
    ).toEqual(['rootfs'])
    // The commands that make the layers: every layer.
    expect(
      await one('scripts/build-vm-guest.sh', (s) =>
        s.replace('-comp zstd', '-comp xz'),
      ),
    ).toEqual(['bun', 'workerd', 'claude', 'codex'])
    // The pinned packing tools: the base and every layer are packed by them.
    expect(
      await one('scripts/build-vm-guest.sh', (s) =>
        s.replace('squashfs-tools=', 'squashfs-tools=9'),
      ),
    ).toEqual(['rootfs', 'bun', 'workerd', 'claude', 'codex'])
    // Each architecture has keys of its own.
    const x = inputKeys('x64', a),
      arm = inputKeys('arm64', a)
    expect(x.kernel).not.toBe(arm.kernel)
    expect(x.rootfs).not.toBe(arm.rootfs)
    expect(x.layers.codex).not.toBe(arm.layers.codex)
  })
})

describe('a build keeps what did not change', () => {
  const entry = (name: string, inputs: string) => ({
    file: `blobs/${'a'.repeat(64)}/${name}`,
    sha256: 'a'.repeat(64),
    size: 1,
    unpacked: { sha256: 'a'.repeat(64), size: 1 },
    inputs,
  })
  const layer = (name: string, inputs: string): GuestLayerEntry => ({
    ...entry(`${name}.sqfs`, inputs),
    name,
    version: '1.0.0',
    requires: [],
  })
  const keys = {
    kernel: 'k1',
    rootfs: 'r1',
    layers: { bun: 'b1', claude: 'c1', codex: 'x1' },
  }
  const published = (): PlatformEntries => ({
    kernel: entry('vmlinux.gz', 'k1'),
    rootfs: entry('rootfs.ext4.gz', 'r1'),
    layers: [layer('bun', 'b1'), layer('claude', 'c1'), layer('codex', 'x1')],
  })
  const names = ['bun', 'claude', 'codex']

  test('nothing published yet: everything is built', () => {
    const k = keptEntries(keys, [undefined, undefined], names)
    expect(k.kernel).toBe(false)
    expect(k.rootfs).toBe(false)
    expect([...k.layers.keys()]).toEqual([])
  })

  test('the same inputs: every file is kept, as the very entry that was published', () => {
    const was = published()
    const k = keptEntries(keys, [was, was], names)
    expect(k.kernel).toBe(true)
    expect(k.rootfs).toBe(true)
    expect(k.layers.get('codex')).toBe(was.layers![2]!)
    expect([...k.layers.keys()]).toEqual(names)
  })

  test('a new Codex: only the codex layer is built; a file published without a key is built too', () => {
    const was = published()
    const k = keptEntries(
      { ...keys, layers: { ...keys.layers, codex: 'x2' } },
      [was, was],
      names,
    )
    expect(k.kernel).toBe(true)
    expect(k.rootfs).toBe(true)
    expect([...k.layers.keys()]).toEqual(['bun', 'claude'])
    // One platform's kernel differs: the one compile gives both, so both go.
    const other = { ...published(), kernel: entry('bzImage.gz', 'k0') }
    expect(keptEntries(keys, [was, other], names).kernel).toBe(false)
    const { inputs: _, ...unkeyed } = was.rootfs!
    expect(keptEntries(keys, [{ ...was, rootfs: unkeyed }], names).rootfs).toBe(
      false,
    )
  })
})

describe('files are published under the sha256 of their bytes', () => {
  test('a .gz is gzipped with no name or time (the same bytes give the same file); a layer goes as it is', async () => {
    const out = await mkdtemp(join(tmp, 'blob-'))
    const bytes = Buffer.from('a kernel '.repeat(5000))
    await writeFile(join(out, 'raw'), bytes)
    const gz = await stageBlob(out, join(out, 'raw'), 'vmlinux.gz', 'key1')
    expect(gz.file).toBe(`blobs/${gz.sha256}/vmlinux.gz`)
    expect(gz.inputs).toBe('key1')
    const stored = await readFile(join(out, gz.file))
    expect(stored.length).toBe(gz.size)
    expect(gunzipSync(stored).equals(bytes)).toBe(true)
    expect(gz.unpacked).toEqual({
      sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    })
    // Again, later: the same address.
    await Bun.sleep(1100)
    expect((await stageBlob(out, join(out, 'raw'), 'vmlinux.gz')).file).toBe(
      gz.file,
    )
    const raw = await stageBlob(out, join(out, 'raw'), 'codex.sqfs')
    expect(raw.unpacked).toEqual({ sha256: raw.sha256, size: raw.size })
    expect((await readFile(join(out, raw.file))).equals(bytes)).toBe(true)
  })

  test("a Mac's vz helper built from the published inputs keeps the published entry; a changed one is staged", async () => {
    const helper = join(tmp, 'mirab-vz')
    await writeFile(helper, 'a helper')
    const first = await mkdtemp(join(tmp, 'helper-'))
    const one = await stageHelper('darwin-x64', first, { vz: helper })
    const vz = one.platforms['darwin-x64']!.vz!
    expect(vz.inputs).toBe(helperInputKeys('darwin-x64').vz)
    expect(existsSync(join(first, vz.file))).toBe(true)
    // Published; the next run builds a helper whose bytes differ (a
    // signature, a timestamp) from the same source.
    const previous = {
      manifest: {
        platforms: { 'darwin-x64': { ...one.platforms['darwin-x64'] } },
      },
    } as never
    await writeFile(helper, 'a helper, built again')
    const second = await mkdtemp(join(tmp, 'helper-'))
    const two = await stageHelper(
      'darwin-x64',
      second,
      { vz: helper },
      previous,
    )
    expect(two.platforms['darwin-x64']!.vz).toEqual(vz)
    expect(existsSync(join(second, 'blobs'))).toBe(false)
    // Its source changed: the new one is published.
    const stale = {
      manifest: {
        platforms: { 'darwin-x64': { vz: { ...vz, inputs: 'f'.repeat(64) } } },
      },
    } as never
    const third = await mkdtemp(join(tmp, 'helper-'))
    const three = await stageHelper('darwin-x64', third, { vz: helper }, stale)
    expect(three.platforms['darwin-x64']!.vz!.sha256).not.toBe(vz.sha256)
    expect(
      existsSync(join(third, three.platforms['darwin-x64']!.vz!.file)),
    ).toBe(true)
  })
})

describe('one manifest from every build', () => {
  test('a version that changes only codex names the same files as the one before, but for the codex layer', async () => {
    const key = throwawayKeys()
    const V1 = versionAt(1_796_200_000),
      V2 = versionAt(1_796_286_400)
    const dir = await mkdtemp(join(tmp, 'bucket-'))
    const layers = (codex: string) =>
      ['bun', 'claude', 'codex'].map((name) => ({
        name,
        bytes: Buffer.from(`${name} ${name === 'codex' ? codex : 'one'}`),
        requires: name === 'codex' ? ['bun'] : [],
        inputs: inputKey([name, name === 'codex' ? codex : 'one']),
      }))
    const base = {
      kernel: Buffer.from('kernel'),
      rootfs: Buffer.from('rootfs'),
    }
    const bucket = await publishGuest(dir, {
      version: V1,
      key,
      contents: { 'linux-x64': base },
      layers: { 'linux-x64': layers('one') },
    })
    setLatest(bucket, V1)
    const fetchBucket = (async (url: string) => {
      const body = bucket.get(new URL(url).pathname.slice(1))
      return body
        ? new Response(new Blob([new Uint8Array(body)]))
        : new Response('no', { status: 404 })
    }) as unknown as typeof fetch
    // The build reads the published latest, signature first.
    const latest = await publishedLatest(
      'http://b',
      key.publicKeys,
      fetchBucket,
    )
    expect(latest!.manifest.version).toBe(V1)
    await expect(
      publishedLatest('http://b', throwawayKeys().publicKeys, fetchBucket),
    ).rejects.toThrow(/does not verify/)
    expect(
      await publishedLatest(
        'http://b',
        key.publicKeys,
        (async () =>
          new Response('no', { status: 404 })) as unknown as typeof fetch,
      ),
    ).toBeUndefined()

    // The next run: codex's inputs changed, nothing else did.
    const was = latest!.manifest.platforms['linux-x64']!
    const kept = keptEntries(
      {
        kernel: 'unkeyed in this fixture',
        rootfs: 'unkeyed in this fixture',
        layers: {
          bun: inputKey(['bun', 'one']),
          claude: inputKey(['claude', 'one']),
          codex: inputKey(['codex', 'two']),
        },
      },
      [was],
      ['bun', 'claude', 'codex'],
    )
    expect([...kept.layers.keys()]).toEqual(['bun', 'claude'])
    const out = await mkdtemp(join(tmp, 'build-'))
    await writeFile(join(out, 'codex'), 'codex two')
    const codex: GuestLayerEntry = {
      ...(await stageBlob(
        out,
        join(out, 'codex'),
        'codex.sqfs',
        inputKey(['codex', 'two']),
      )),
      name: 'codex',
      version: '2.0.0',
      requires: ['bun'],
    }
    const next = await writeVmManifest(join(out, V2), {
      version: V2,
      commit: 'def456',
      platforms: mergeBuilds([
        {
          platforms: {
            'linux-x64': {
              kernel: was.kernel,
              rootfs: was.rootfs,
              layers: [
                kept.layers.get('bun')!,
                kept.layers.get('claude')!,
                codex,
              ],
            },
          },
        },
      ]),
    })
    expect(guestManifestSchema.parse(next).version).toBe(V2)
    const before = new Map(
      manifestFiles(latest!.manifest).map((e) => [e.file, e]),
    )
    const added = manifestFiles(next).filter((e) => !before.has(e.file))
    expect(added.map((e) => e.file)).toEqual([codex.file])
    expect(manifestFiles(next)).toHaveLength(5)
  })

  test('two builds give one platform its roles; neither may give the same one twice, and a platform must be whole', async () => {
    const e = (n: string) => ({
      file: `blobs/${'a'.repeat(64)}/${n}`,
      sha256: 'a'.repeat(64),
      size: 1,
      unpacked: { sha256: 'b'.repeat(64), size: 2 },
    })
    const images = {
      platforms: {
        'darwin-x64': {
          kernel: e('bzImage.gz'),
          rootfs: e('rootfs.ext4.gz'),
          layers: [],
        },
      },
    }
    const helper = { platforms: { 'darwin-x64': { vz: e('mirab-vz.gz') } } }
    const merged = mergeBuilds([images, helper])
    expect(Object.keys(merged['darwin-x64']!).sort()).toEqual([
      'kernel',
      'layers',
      'rootfs',
      'vz',
    ])
    expect(() => mergeBuilds([images, images])).toThrow(/two builds give/)
    const dir = await mkdtemp(join(tmp, 'manifest-'))
    const version = versionAt(1_796_200_000)
    await expect(
      writeVmManifest(dir, { version, platforms: mergeBuilds([images]) }),
    ).rejects.toThrow(/darwin-x64 image is missing its vz/)
    await expect(
      writeVmManifest(dir, {
        version,
        platforms: merged,
        require: ['linux-x64'],
      }),
    ).rejects.toThrow(/no linux-x64 image/)
    // Platforms share files (one x64 rootfs): each is listed once.
    const m = await writeVmManifest(dir, {
      version,
      commit: 'c',
      platforms: {
        ...merged,
        'linux-x64': {
          kernel: e('vmlinux.gz'),
          rootfs: e('rootfs.ext4.gz'),
          layers: [],
        },
      },
    })
    expect(
      manifestFiles(m)
        .map((x) => x.file.split('/')[2])
        .sort(),
    ).toEqual(['bzImage.gz', 'mirab-vz.gz', 'rootfs.ext4.gz', 'vmlinux.gz'])
  })
})
