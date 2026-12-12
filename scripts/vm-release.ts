// mirab-guest, the published microVM guest image (src/isolation/guest-image.ts
// has its versions, layout and signature; src/isolation/image.ts reads it),
// all from the one recipe (guest-agent/rootfs.Dockerfile and
// layers.Dockerfile via scripts/build-vm-guest.sh): a base plus one layer per
// tool (APS 29 §1-2). guest.yml builds each architecture on its own runner,
// its publish job writes the manifest, our signing machine signs it
// (tools/pq-sign: LMS and ML-DSA-87), and the publish job checks both
// signatures here before it uploads anything:
//
//   bun scripts/vm-release.ts build x64 <out> [--previous <base url>]
//                                                 linux-x64 (vmlinux) and darwin-x64 (bzImage):
//                                                 one kernel, one base rootfs, the layers
//   bun scripts/vm-release.ts build arm64 <out> [--previous <base url>]
//                                                 darwin-arm64 (Image, arm64 rootfs and layers)
//   bun scripts/vm-release.ts helper <platform> <out> --vz <mirab-vz> [--agent <agent>] [--previous <base url>]
//                                                 a Mac's vz helper (and the macOS guest agent)
//     each writes <out>/build.json (the manifest entries of what it built or
//     kept) and <out>/blobs/<sha256>/<name> (the files it built). With
//     --previous, a file whose inputs are the published latest's (inputKeys)
//     is not built or uploaded again: its entry is that version's, same bytes,
//     so no machine downloads it again. The base is also kept when its Ubuntu
//     packages are the published base's.
//   bun scripts/vm-release.ts version             a new version, v<MST date>-<epoch>, for now
//   bun scripts/vm-release.ts manifest <dir> <version> <build.json>...
//                                                 <dir>/manifest.json from every build's entries
//                                                 (and <dir>/components.json's sha256)
//   bun scripts/vm-release.ts verify <manifest.json> [--keys <keys.json>]
//                                                 <manifest.json>.sig.lms and .sig.mldsa87 both
//                                                 verify with mirab's own verifier and keys
//                                                 (--keys: {"lms","mldsa87"}, base64, instead)
//   bun scripts/vm-release.ts files <manifest.json>
//                                                 `<file> <sha256>` for every file it names
//   bun scripts/vm-release.ts check-latest <latest.json> <version> [--manifest <m> --commit <sha>]
//                                                 guest.yml: `latest` only moves forward, in
//                                                 time and in history
//   bun scripts/vm-release.ts install <version> --config-dir <dir>
//                                                 guest.yml's boot job: install by name
//   bun scripts/vm-release.ts floor [<base url>]   release.yml: the verified latest for this
//                                                 guest protocol, stamped as guest_floor
//
// `bun run vm:image` (scripts/build-vm-image.ts) builds the guest with the
// same recipe for a local install.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { PassThrough, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import {
  MIN_MIRAB_BY_PROTOCOL,
  GUEST_PUBLIC_KEYS,
  GUEST_SIGNATURES,
  guestKeyFingerprints,
  guestLatestSchema,
  guestManifestJson,
  guestManifestSchema,
  guestVersion,
  guestManifestHeaderSchema,
  guestVersionEpoch,
  protocolLatestPath,
  publishedManifest,
  verifyGuestSignatures,
  type GuestFileEntry,
  type GuestPublicKeys,
  type GuestSignatureKind,
  type GuestLayerEntry,
  type GuestManifest,
} from '../src/isolation/guest-image'
import {
  dockerBuildArgs,
  kernelSpec,
  layerSpecs,
  loadGuestComponents,
  guestComponentsSchema,
  toolSpecs,
} from './guest-components'
import {
  ensureVmImage,
  GUEST_RELEASES,
  VM_PLATFORMS,
  type VmPlatform,
} from '../src/isolation/image'
import { GUEST_PROTOCOL } from '../src/isolation/session'

const ROOT = resolve(import.meta.dir, '..')

function run(argv: string[], env: Record<string, string> = {}) {
  const r = spawnSync(argv[0]!, argv.slice(1), {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  })
  if (r.status !== 0)
    throw new Error(`${argv.join(' ')} exited ${r.status ?? r.signal}`)
}

/** The guest from the one recipe, into `<work>`: the base (rootfs.ext4), the
 *  tool layers (layers/<name>.sqfs), the guest agent, and mirab's kernel for
 *  this architecture (Image on arm64; bzImage and vmlinux from one x86_64
 *  compile). `env`: scripts/build-vm-guest.sh's MIRAB_GUEST_* settings. */
export function buildGuest(work: string, env: Record<string, string> = {}) {
  run(['sh', join(ROOT, 'scripts/build-vm-guest.sh'), work], env)
}

/** sha256 over `parts`, each prefixed by its length (so no two lists of
 *  parts read as the same bytes). */
export function inputKey(parts: (string | Uint8Array)[]): string {
  const h = createHash('sha256')
  for (const p of parts) {
    const bytes = typeof p === 'string' ? Buffer.from(p) : p
    h.update(`${bytes.length}:`)
    h.update(bytes)
  }
  return h.digest('hex')
}

/** The `# >>> recipe: <name>` … `# <<< recipe: <name>` blocks of
 *  scripts/build-vm-guest.sh: the commands that make one kind of file. */
export function recipe(script: string, name: string): string {
  const blocks = [
    ...script.matchAll(
      new RegExp(
        `^[ \\t]*# >>> recipe: ${name}\\n([\\s\\S]*?)^[ \\t]*# <<< recipe: ${name}\\n`,
        'gm',
      ),
    ),
  ].map((m) => m[1]!)
  if (blocks.length === 0)
    throw new Error(`scripts/build-vm-guest.sh has no recipe block '${name}'`)
  return blocks.join('\n')
}

/** Every file under `dir`, as `<relative path>` and its bytes, in name order. */
function tree(dir: string, under = ''): (string | Uint8Array)[] {
  return readdirSync(join(dir, under), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => {
      const rel = under ? `${under}/${e.name}` : e.name
      return e.isDirectory()
        ? tree(dir, rel)
        : [rel, readFileSync(join(dir, rel))]
    })
}

/**
 * What each file of an architecture's guest is built from, as one sha256 per
 * file. A file is published again only when its key changes (the base: also
 * when its Ubuntu packages do), so a new Codex gives a new codex layer and
 * the same kernel, base and other layers, byte for byte.
 * - kernel: its config, the pinned source, and the commands that compile it;
 * - rootfs: the base's Dockerfile and build args, init, layers.sh, the guest
 *   agent's source and protocol, and the commands that build it;
 * - a layer: its stage's Dockerfile and build args (Bun's version and
 *   sha256), the tool's package.json and bun.lock, and the commands that
 *   make the image.
 */
export function inputKeys(
  arch: 'x64' | 'arm64',
  root: string = ROOT,
): { kernel: string; rootfs: string; layers: Record<string, string> } {
  const read = (path: string) => readFileSync(join(root, path))
  const script = read('scripts/build-vm-guest.sh').toString('utf8')
  const inventory = loadGuestComponents(
    join(root, 'guest-agent/components.json'),
  )
  const args = dockerBuildArgs(inventory)
  const kernel = kernelSpec(inventory)
  const tools = new Map(toolSpecs(inventory).map((t) => [t.id, t]))
  return {
    kernel: inputKey([
      'kernel',
      arch,
      recipe(script, 'kernel'),
      read(
        `guest-agent/${arch === 'x64' ? 'kernel-x86_64.config' : 'kernel-arm64-vz.config'}`,
      ),
      kernel.version,
      kernel.sha256,
    ]),
    rootfs: inputKey([
      'rootfs',
      arch,
      recipe(script, 'common'),
      recipe(script, 'rootfs'),
      read('guest-agent/rootfs.Dockerfile'),
      JSON.stringify(args.rootfs),
      read('guest-agent/init-mirab.sh'),
      read('guest-agent/layers.sh'),
      read('guest-agent/Cargo.toml'),
      read('guest-agent/Cargo.lock'),
      ...tree(join(root, 'guest-agent/src')),
      read('src/isolation/guest-protocol.json'),
    ]),
    layers: Object.fromEntries(
      layerSpecs(inventory).map((l) => {
        const tool = tools.get(l.name)
        // Each layer hashes only the build args its stage uses: workerd builds
        // directly from the base (no Bun), while Bun and npm tools use BUN_*.
        const layerArgs = Object.fromEntries(
          Object.entries(args.layers).filter(([k]) =>
            l.name === 'workerd'
              ? k.startsWith('WORKERD_')
              : k.startsWith('BUN_'),
          ),
        )
        return [
          l.name,
          inputKey([
            'layer',
            l.name,
            arch,
            recipe(script, 'pack'),
            recipe(script, 'layers'),
            read('guest-agent/layers.Dockerfile'),
            JSON.stringify(layerArgs),
            ...(tool
              ? [
                  read(`${tool.install.dir}/package.json`),
                  read(`${tool.install.dir}/bun.lock`),
                ]
              : []),
          ]),
        ]
      }),
    ),
  }
}

/** What a Mac's vz helper and the macOS guest agent are built from. */
export function helperInputKeys(
  platform: VmPlatform,
  root: string = ROOT,
): { vz: string; agent: string } {
  const read = (path: string) => readFileSync(join(root, path))
  return {
    vz: inputKey([
      'vz',
      platform,
      read('vz/mirab-vz.swift'),
      read('vz/mirab-vz.entitlements'),
      read('scripts/build-vz-helper.sh'),
    ]),
    agent: inputKey([
      'agent',
      platform,
      read('guest-agent/Cargo.toml'),
      read('guest-agent/Cargo.lock'),
      ...tree(join(root, 'guest-agent/src')),
      read('src/isolation/guest-protocol.json'),
    ]),
  }
}

/** One platform's entries, whole or in part (a build gives some roles). */
export type PlatformEntries = {
  kernel?: GuestFileEntry
  rootfs?: GuestFileEntry
  vz?: GuestFileEntry
  agent?: GuestFileEntry
  layers?: GuestLayerEntry[]
}
/** `<out>/build.json`: what one build job contributes to the manifest. */
export interface BuildResult {
  platforms: Partial<Record<VmPlatform, PlatformEntries>>
  /** The base's Ubuntu packages (dpkg.tsv), per architecture. */
  dpkg?: Record<string, string>
}

/**
 * `<path>` as a published file in `<out>/blobs/<sha256>/<name>`: gzipped
 * (`<name>` ends `.gz`) or as it is. The sha256 in the path is that of the
 * bytes published; the entry also has the sha256 of what they unpack to.
 */
export async function stageBlob(
  out: string,
  path: string,
  name: string,
  inputs?: string,
): Promise<GuestFileEntry> {
  const gz = name.endsWith('.gz')
  const packed = createHash('sha256'),
    unpacked = createHash('sha256')
  let size = 0,
    unpackedSize = 0
  await mkdir(join(out, 'blobs'), { recursive: true })
  const part = join(out, 'blobs', `.part-${process.pid}-${basename(name)}`)
  const tap = (f: (c: Buffer) => void) =>
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        f(chunk)
        done(null, chunk)
      },
    })
  await pipeline(
    createReadStream(path),
    tap((c) => {
      unpacked.update(c)
      unpackedSize += c.length
    }),
    // No name or time in the header: the same bytes give the same file.
    gz ? createGzip({ level: 6 }) : new PassThrough(),
    tap((c) => {
      packed.update(c)
      size += c.length
    }),
    createWriteStream(part),
  )
  const sha256 = packed.digest('hex')
  await mkdir(join(out, 'blobs', sha256), { recursive: true })
  await rename(part, join(out, 'blobs', sha256, name))
  return {
    file: `blobs/${sha256}/${name}`,
    sha256,
    size,
    unpacked: { sha256: unpacked.digest('hex'), size: unpackedSize },
    ...(inputs ? { inputs } : {}),
  }
}

/** The published latest for this source's guest protocol at `base`: its
 *  manifest, once its signature verifies, and its inventory (checked against
 *  the manifest's sha256). Undefined when nothing is published yet. What a
 *  build keeps unchanged files from. */
export async function publishedLatest(
  base: string,
  publicKeys: GuestPublicKeys = GUEST_PUBLIC_KEYS,
  fetchImpl: typeof fetch = fetch,
): Promise<{ manifest: GuestManifest; components?: Buffer } | undefined> {
  const manifest = await latestManifest(base, publicKeys, fetchImpl)
  if (!manifest) return undefined
  let components: Buffer | undefined
  if (manifest.components) {
    const url = `${base}/${manifest.version}/components.json`
    const r = await fetchImpl(url)
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    components = Buffer.from(await r.arrayBuffer())
    if (
      createHash('sha256').update(components).digest('hex') !==
      manifest.components.sha256
    )
      throw new Error(
        `mirab-guest ${manifest.version}'s components.json is not the one its manifest names`,
      )
  }
  return { manifest, components }
}

/** The Ubuntu packages `components` (a published inventory) lists for
 *  `arch`, as dpkg.tsv lines. */
function publishedDpkg(components: Buffer | undefined, arch: string) {
  if (!components) return undefined
  const inventory = guestComponentsSchema.parse(
    JSON.parse(components.toString('utf8')),
  )
  const list = inventory.components.find((c) => c.kind === 'base-os')
    ?.installed?.[arch]
  return list?.map((p) => `${p.package}\t${p.version}\n`).join('')
}

/**
 * Which published files a build keeps, bytes and all: the ones built from
 * the very inputs this checkout has (their `inputs` key is this build's).
 * `before`: the published latest's entries for each platform this
 * architecture builds (one kernel each; one base and one set of layers
 * between them). The base is only a candidate: it is rebuilt all the same,
 * and kept when its Ubuntu packages turn out to be the published ones.
 */
export function keptEntries(
  keys: ReturnType<typeof inputKeys>,
  before: (PlatformEntries | undefined)[],
  layerNames: string[],
): { kernel: boolean; rootfs: boolean; layers: Map<string, GuestLayerEntry> } {
  const first = before[0]
  return {
    kernel:
      before.length > 0 &&
      before.every((b) => b?.kernel?.inputs === keys.kernel),
    rootfs: first?.rootfs?.inputs === keys.rootfs,
    layers: new Map(
      layerNames.flatMap((name) => {
        const was = first?.layers?.find((x) => x.name === name)
        return was && was.inputs === keys.layers[name] ? [[name, was]] : []
      }),
    ),
  }
}

/** Every platform's image this runner's architecture builds, into
 *  `<out>/build.json` and `<out>/blobs/`. `previous`: the published latest;
 *  a file whose inputs are unchanged keeps its entry, and isn't built. */
export async function build(
  arch: 'x64' | 'arm64',
  out: string,
  previous?: { manifest: GuestManifest; components?: Buffer },
): Promise<BuildResult> {
  // Linux with Docker, or a Mac whose Docker (Colima) runs this architecture.
  const docker = spawnSync(
    'docker',
    ['info', '--format', '{{.Architecture}}'],
    {
      encoding: 'utf8',
    },
  ).stdout.trim()
  const want = arch === 'x64' ? 'x86_64' : 'aarch64'
  if (docker !== want)
    throw new Error(
      `the ${arch} images build with a ${want} Docker (this one: ${docker || 'none'})`,
    )
  const platforms: VmPlatform[] =
    arch === 'x64' ? ['linux-x64', 'darwin-x64'] : ['darwin-arm64']
  const keys = inputKeys(arch)
  const layers = layerSpecs(loadGuestComponents())
  const before = platforms.map((p) => previous?.manifest.platforms[p])
  const first = before[0]
  const kept = keptEntries(
    keys,
    before,
    layers.map((l) => l.name),
  )
  const keptKernel = kept.kernel,
    keptLayers = kept.layers
  // A fresh directory every time: build-vm-guest.sh keeps any file that is
  // already there, and one left by an earlier build would be published as
  // this build's, under this build's input key.
  const work = join(out, '.guest')
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  // The base is rebuilt every time (today's Ubuntu packages) and kept only
  // when its inputs and its installed packages are the published base's.
  const wasDpkg = kept.rootfs
    ? publishedDpkg(previous?.components, arch)
    : undefined
  if (wasDpkg) await writeFile(join(work, 'published-dpkg.tsv'), wasDpkg)
  buildGuest(work, {
    MIRAB_GUEST_FRESH: '1',
    MIRAB_GUEST_PARTS: [
      'rootfs',
      ...(keptKernel ? [] : ['kernel']),
      ...layers.filter((l) => !keptLayers.has(l.name)).map((l) => l.name),
    ].join(' '),
    ...(wasDpkg
      ? { MIRAB_GUEST_KEEP_ROOTFS: join(work, 'published-dpkg.tsv') }
      : {}),
  })
  const built = (name: string) => {
    if (!existsSync(join(work, name)))
      throw new Error(`build-vm-guest.sh produced no ${name}`)
    return join(work, name)
  }
  const rootfs = existsSync(join(work, 'rootfs.ext4'))
    ? await stageBlob(out, built('rootfs.ext4'), 'rootfs.ext4.gz', keys.rootfs)
    : first!.rootfs
  const layerEntries: GuestLayerEntry[] = []
  for (const l of layers)
    layerEntries.push(
      keptLayers.get(l.name) ?? {
        ...(await stageBlob(
          out,
          built(`layers/${l.name}.sqfs`),
          `${l.name}.sqfs`,
          keys.layers[l.name],
        )),
        name: l.name,
        version: l.version,
        requires: l.requires,
      },
    )
  const result: BuildResult = {
    platforms: {},
    dpkg: { [arch]: await readFile(built('dpkg.tsv'), 'utf8') },
  }
  for (const [i, platform] of platforms.entries()) {
    const file = VM_PLATFORMS[platform].kernel
    result.platforms[platform] = {
      kernel: keptKernel
        ? before[i]!.kernel
        : await stageBlob(out, built(file), `${file}.gz`, keys.kernel),
      rootfs,
      layers: layerEntries,
    }
  }
  await rm(work, { recursive: true, force: true })
  await writeFile(
    join(out, 'build.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  return result
}

/** A Mac's vz helper (and, on Apple silicon, the macOS guest agent), built
 *  by the caller, as `<out>/build.json` and `<out>/blobs/`. */
export async function stageHelper(
  platform: VmPlatform,
  out: string,
  files: { vz: string; agent?: string },
  previous?: { manifest: GuestManifest },
): Promise<BuildResult> {
  const keys = helperInputKeys(platform)
  const was = previous?.manifest.platforms[platform] as
    PlatformEntries | undefined
  const entries: PlatformEntries = {
    vz:
      was?.vz?.inputs === keys.vz
        ? was.vz
        : await stageBlob(out, files.vz, 'mirab-vz.gz', keys.vz),
  }
  if (files.agent)
    entries.agent =
      was?.agent?.inputs === keys.agent
        ? was.agent
        : await stageBlob(out, files.agent, 'mirab-guest-agent.gz', keys.agent)
  const result: BuildResult = { platforms: { [platform]: entries } }
  await mkdir(out, { recursive: true })
  await writeFile(
    join(out, 'build.json'),
    JSON.stringify(result, null, 2) + '\n',
  )
  return result
}

/** The signature files next to `path` (a manifest.json), by kind; one
 *  that isn't there is left out (and refused by the check). */
export async function readSignatures(
  path: string,
): Promise<Partial<Record<GuestSignatureKind, string>>> {
  const dir = resolve(path, '..')
  const out: Partial<Record<GuestSignatureKind, string>> = {}
  for (const [kind, name] of Object.entries(GUEST_SIGNATURES)) {
    const f = join(dir, name)
    if (existsSync(f))
      out[kind as GuestSignatureKind] = await readFile(f, 'utf8')
  }
  return out
}

/** Both signatures next to `path` verify with `publicKeys` (mirab's own
 *  check), and the manifest parses: what guest.yml checks before uploading. */
export async function checkSignedManifest(
  path: string,
  publicKeys: GuestPublicKeys = GUEST_PUBLIC_KEYS,
): Promise<GuestManifest> {
  const bytes = await readFile(path)
  const refused = verifyGuestSignatures(
    bytes,
    await readSignatures(path),
    publicKeys,
  )
  if (refused) throw new Error(`refusing ${path}: ${refused}`)
  return guestManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
}

/** `latest` only moves forward: `next` must be newer than what `current`
 *  (the published latest.json, if any) names. */
export function checkLatestMoves(
  current: string | undefined,
  next: string,
): void {
  const n = guestVersionEpoch(next)
  if (n === undefined) throw new Error(`${next} is not a mirab-guest version`)
  if (current === undefined) return
  const was = guestLatestSchema.parse(JSON.parse(current)).version
  if (n <= guestVersionEpoch(was)!)
    throw new Error(
      `latest is ${was}; ${next} is not newer, and latest never moves back`,
    )
}

/** The first guest protocol whose images are signed post-quantum (LMS and
 *  ML-DSA-87). Older ones carry one Ed25519 signature, which no mirab from
 *  this source checks. */
export const FIRST_PQ_GUEST_PROTOCOL = 4

/** `latest` never moves to older contents: the current latest's manifest
 *  (signatures checked, then read as its own guest protocol's manifest)
 *  names a commit that must be `commit` or an ancestor of it. A rerun of an
 *  old run, or a build of another branch, stops here. The same across a
 *  protocol bump: latest.json moves from a protocol-3 image to a protocol-4
 *  one under exactly these rules. A manifest from before the post-quantum
 *  signatures (protocol 2 or 3) can't be checked with these keys: it is read
 *  for its commit only, which decides nothing but whether to refuse. */
export async function checkLatestCommit(
  current: {
    manifest: Buffer
    signatures: Partial<Record<GuestSignatureKind, string>>
  },
  commit: string,
  isAncestor: (older: string, newer: string) => boolean = gitIsAncestor,
  publicKeys: GuestPublicKeys = GUEST_PUBLIC_KEYS,
): Promise<void> {
  const refused = verifyGuestSignatures(
    current.manifest,
    current.signatures,
    publicKeys,
  )
  if (refused) {
    let protocol: number | undefined
    try {
      protocol = guestManifestHeaderSchema.parse(
        JSON.parse(current.manifest.toString('utf8')),
      ).protocol
    } catch {
      protocol = undefined
    }
    if (protocol === undefined || protocol >= FIRST_PQ_GUEST_PROTOCOL)
      throw new Error(
        `the current latest's manifest does not verify (${refused}); not moving latest`,
      )
  }
  // By its own protocol's schema: the pointer may name an image published
  // before this layout (latest.json named a protocol-2, one-rootfs image
  // when the first layered one was published), and still only moves on to
  // a descendant of it.
  const was = publishedManifest(JSON.parse(current.manifest.toString('utf8')))
  if (was.commit !== commit && !isAncestor(was.commit, commit))
    throw new Error(
      `latest is ${was.version}, built from ${was.commit}, which is not an ancestor of ${commit}; latest never moves to older contents`,
    )
}

/** The floor a release stamps (lib/release.json `guest_floor`): the version
 *  this source's guest protocol pointer names at `base`, once its manifest's
 *  signatures verify with `publicKeys` and names that version. Undefined
 *  when nothing is published for the protocol yet. */
export async function verifiedLatest(
  base: string,
  publicKeys: GuestPublicKeys = GUEST_PUBLIC_KEYS,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  return (await latestManifest(base, publicKeys, fetchImpl))?.version
}

/** The manifest this source's guest protocol pointer names at `base`: both
 *  signatures verified with `publicKeys` before it is read, and naming the
 *  version the pointer does. Undefined when the pointer isn't there yet. */
async function latestManifest(
  base: string,
  publicKeys: GuestPublicKeys,
  fetchImpl: typeof fetch,
): Promise<GuestManifest | undefined> {
  const get = async (url: string) => {
    const r = await fetchImpl(url)
    if (r.status === 404) return undefined
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    return Buffer.from(await r.arrayBuffer())
  }
  const pointer = await get(`${base}/${protocolLatestPath(GUEST_PROTOCOL)}`)
  if (!pointer) return undefined
  const version = guestLatestSchema.parse(
    JSON.parse(pointer.toString('utf8')),
  ).version
  const raw = await get(`${base}/${version}/manifest.json`)
  if (!raw) throw new Error(`mirab-guest ${version} has no manifest`)
  const signatures: Partial<Record<GuestSignatureKind, string>> = {}
  for (const [kind, name] of Object.entries(GUEST_SIGNATURES)) {
    const sig = await get(`${base}/${version}/${name}`)
    if (sig) signatures[kind as GuestSignatureKind] = sig.toString('utf8')
  }
  const refused = verifyGuestSignatures(raw, signatures, publicKeys)
  if (refused) throw new Error(`mirab-guest ${version}'s manifest: ${refused}`)
  const manifest = guestManifestSchema.parse(JSON.parse(raw.toString('utf8')))
  if (manifest.version !== version)
    throw new Error(`mirab-guest ${version}'s manifest names another version`)
  return manifest
}

/** `<config dir>/isolation.json` turns `vm` on with its default paths
 *  (the installed image), unless the owner set `vm` up already. `bun run
 *  vm:image` and `install` both do this. */
export async function enableVm(configDir: string): Promise<boolean> {
  const isolation = join(configDir, 'isolation.json')
  const current = existsSync(isolation)
    ? JSON.parse(await readFile(isolation, 'utf8'))
    : {}
  if (current.vm) return false
  current.vm = {}
  await mkdir(configDir, { recursive: true })
  await writeFile(isolation, JSON.stringify(current, null, 2) + '\n')
  return true
}

/** guest.yml's boot job: `version` by name into `configDir`, verified as any
 *  mirab verifies it, and `vm` on in its isolation.json, so the live VM tests
 *  (loadHostConfig) boot it. */
export async function installGuest(
  configDir: string,
  version: string,
  o: Omit<Parameters<typeof ensureVmImage>[0], 'configDir' | 'version'> = {},
) {
  const r = await ensureVmImage({ ...o, configDir, version })
  await enableVm(configDir)
  return r
}

function gitIsAncestor(older: string, newer: string): boolean {
  return (
    spawnSync('git', ['merge-base', '--is-ancestor', older, newer], {
      cwd: ROOT,
    }).status === 0
  )
}

/** Every build's entries as one set of platforms: each role from the build
 *  that gave it. */
export function mergeBuilds(
  builds: BuildResult[],
): Partial<Record<VmPlatform, PlatformEntries>> {
  const platforms: Partial<Record<VmPlatform, PlatformEntries>> = {}
  for (const b of builds)
    for (const [platform, entries] of Object.entries(b.platforms)) {
      const p = (platforms[platform as VmPlatform] ??= {})
      for (const [role, entry] of Object.entries(entries)) {
        if (role in p) throw new Error(`two builds give ${platform}'s ${role}`)
        ;(p as Record<string, unknown>)[role] = entry
      }
    }
  return platforms
}

/** `<dir>/manifest.json` for `platforms`, naming `version`, this tree's
 *  guest protocol and that protocol's minimum mirab (MIN_MIRAB_BY_PROTOCOL),
 *  when it is published, and the sha256 of `<dir>/components.json` when there
 *  is one; refuses a platform that lacks a file (`require`: one that is
 *  missing altogether). */
export async function writeVmManifest(
  dir: string,
  o: {
    version: string
    platforms: Partial<Record<VmPlatform, PlatformEntries>>
    commit?: string
    protocol?: number
    minMirab?: string
    publishedAt?: string
    require?: VmPlatform[]
  },
): Promise<GuestManifest> {
  for (const platform of o.require ?? [])
    if (!o.platforms[platform])
      throw new Error(`no ${platform} image among the builds`)
  for (const [platform, entries] of Object.entries(o.platforms))
    for (const role of Object.keys(VM_PLATFORMS[platform as VmPlatform]))
      // An image without the macOS guest agent still runs Linux VMs.
      if (role !== 'agent' && !(entries as Record<string, unknown>)[role])
        throw new Error(`${platform} image is missing its ${role}`)
  const protocol = o.protocol ?? GUEST_PROTOCOL
  const minMirab = o.minMirab ?? MIN_MIRAB_BY_PROTOCOL[protocol]
  if (!minMirab)
    throw new Error(
      `guest protocol ${protocol} has no row in MIN_MIRAB_BY_PROTOCOL (src/isolation/guest-image.ts)`,
    )
  const componentsPath = join(dir, 'components.json')
  const components = existsSync(componentsPath)
    ? await readFile(componentsPath)
    : undefined
  const manifest = guestManifestSchema.parse({
    name: 'mirab-guest',
    version: o.version,
    protocol,
    min_mirab: minMirab,
    published_at: o.publishedAt ?? new Date().toISOString(),
    ...(components
      ? {
          components: {
            sha256: createHash('sha256').update(components).digest('hex'),
            size: components.length,
          },
        }
      : {}),
    commit:
      o.commit ??
      spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout.trim(),
    platforms: o.platforms,
  })
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), guestManifestJson(manifest))
  return manifest
}

/** Every file a manifest names, once each (platforms share files). */
export function manifestFiles(m: GuestManifest): GuestFileEntry[] {
  const seen = new Map<string, GuestFileEntry>()
  for (const p of Object.values(m.platforms)) {
    if (!p) continue
    const { layers, ...roles } = p
    for (const e of [...Object.values(roles), ...layers])
      if (e) seen.set(e.file, e)
  }
  return [...seen.values()]
}

if (import.meta.main) {
  const [command, a, b] = process.argv.slice(2)
  const flag = (name: string) => {
    const i = process.argv.indexOf(name)
    return i < 0 ? undefined : process.argv[i + 1]
  }
  // --keys <keys.json>: {"lms","mldsa87"} (base64) in place of the keys in
  // mirab's source, for a dry run with throwaway keys.
  const publicKey = async (): Promise<GuestPublicKeys> => {
    const path = flag('--keys')
    return path
      ? (JSON.parse(await readFile(path, 'utf8')) as GuestPublicKeys)
      : GUEST_PUBLIC_KEYS
  }
  const fingerprints = async () => {
    const f = guestKeyFingerprints(await publicKey())
    return `lms ${f.lms}, mldsa87 ${f.mldsa87}`
  }
  // The published latest a build keeps unchanged files from (signature
  // checked); none yet for this guest protocol: everything is built.
  const previous = async () => {
    const base = flag('--previous')
    if (!base) return undefined
    const p = await publishedLatest(base, await publicKey())
    console.error(
      p
        ? `keeping unchanged files from mirab-guest ${p.manifest.version}`
        : `nothing is published for guest protocol ${GUEST_PROTOCOL} at ${base} yet: building every file`,
    )
    return p
  }
  const summary = (r: BuildResult) => {
    for (const [platform, p] of Object.entries(r.platforms)) {
      const { layers, ...roles } = p
      for (const [name, e] of [
        ...Object.entries(roles),
        ...(layers ?? []).map((l) => [l.name, l] as const),
      ])
        console.log(
          `${platform} ${name}: ${e.file} (${e.size} bytes, ${e.unpacked.size} unpacked)${existsSync(join(resolve(b!), e.file)) ? '' : ' kept'}`,
        )
    }
  }
  try {
    if (command === 'build' && b && (a === 'x64' || a === 'arm64'))
      summary(await build(a, resolve(b), await previous()))
    else if (
      command === 'helper' &&
      a &&
      a in VM_PLATFORMS &&
      b &&
      flag('--vz')
    )
      summary(
        await stageHelper(
          a as VmPlatform,
          resolve(b),
          {
            vz: resolve(flag('--vz')!),
            ...(flag('--agent') ? { agent: resolve(flag('--agent')!) } : {}),
          },
          await previous(),
        ),
      )
    else if (command === 'version') console.log(guestVersion())
    else if (command === 'manifest' && a && b) {
      const builds = process.argv.slice(5).filter((x) => x.endsWith('.json'))
      if (builds.length === 0)
        throw new Error('manifest <dir> <version> <build.json>...')
      console.log(
        JSON.stringify(
          await writeVmManifest(resolve(a), {
            version: b,
            platforms: mergeBuilds(
              await Promise.all(
                builds.map(
                  async (f) =>
                    JSON.parse(await readFile(f, 'utf8')) as BuildResult,
                ),
              ),
            ),
            require: Object.keys(VM_PLATFORMS) as VmPlatform[],
          }),
          null,
          2,
        ),
      )
    } else if (command === 'files' && a) {
      for (const e of manifestFiles(
        guestManifestSchema.parse(JSON.parse(await readFile(a, 'utf8'))),
      ))
        console.log(`${e.file} ${e.sha256}`)
    } else if (command === 'verify' && a) {
      const m = await checkSignedManifest(resolve(a), await publicKey())
      console.log(
        `mirab-guest ${m.version}: LMS and ML-DSA-87 both verify (${await fingerprints()})`,
      )
    } else if (command === 'check-latest' && a && b) {
      checkLatestMoves(existsSync(a) ? await readFile(a, 'utf8') : undefined, b)
      const current = flag('--manifest')
      const commit = flag('--commit')
      // A pointer that exists names a commit, and the new one must descend
      // from it: without its manifest or this commit there is no checking.
      if (existsSync(a) && (!current || !commit || !existsSync(current)))
        throw new Error(
          'check-latest: the pointer exists, so --manifest <its manifest.json> and --commit <sha> are required',
        )
      if (current && commit)
        await checkLatestCommit(
          {
            manifest: await readFile(current),
            signatures: await readSignatures(current),
          },
          commit,
          gitIsAncestor,
          await publicKey(),
        )
    } else if (command === 'floor') {
      // release.yml's package job: prints the verified latest, or nothing.
      const v = await verifiedLatest(a ?? GUEST_RELEASES, await publicKey())
      if (v) console.log(v)
    } else if (command === 'install' && a && flag('--config-dir')) {
      // guest.yml's boot job: this version by name from the public bucket,
      // verified as any mirab verifies it.
      console.log(
        await installGuest(resolve(flag('--config-dir')!), a, {
          log: (l) => console.log(l),
        }),
      )
    } else
      throw new Error(
        'usage: vm-release.ts build <x64|arm64> <out> [--previous <base url>] | helper <platform> <out> --vz <file> [--agent <file>] [--previous <base url>] | version | manifest <dir> <version> <build.json>... | files <manifest.json> | verify <manifest.json> [--keys <keys.json>] | check-latest <latest.json> <version> [--manifest <current manifest.json> --commit <sha>] | install <version> --config-dir <dir> | floor [<base url>]',
      )
  } catch (e) {
    console.error(`vm-release: ${(e as Error).message}`)
    process.exit(1)
  }
}
