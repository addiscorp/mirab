// The published microVM guest images (src/isolation/image.ts reads them), all
// from the one recipe (guest-agent/rootfs.Dockerfile via
// scripts/build-vm-guest.sh). The release workflow builds each architecture on
// its own runner, gzips the files, and the publish job writes the manifest:
//
//   bun scripts/vm-release.ts build x64 <out>     linux-x64 (vmlinux) and darwin-x64
//                                                 (bzImage): one kernel, one rootfs
//   bun scripts/vm-release.ts build arm64 <out>   darwin-arm64 (Image, arm64 rootfs)
//   scripts/build-vz-helper.sh                    mirab-vz for each Mac (macOS)
//   cargo build (guest-agent/, on Apple silicon)  mirab-guest-agent for macOS guests (darwin-arm64)
//   gzip -n <out>/<platform>/*                    what is uploaded
//   bun scripts/vm-release.ts manifest <vm dir>   <vm dir>/manifest.json from <vm dir>/<platform>/*.gz
//   bun scripts/vm-release.ts promote <vm dir> <X.Y.Z>
//                                                 promote.yml: checks a copy of a canary's vm/
//                                                 and names the stable release in its manifest
//   bun scripts/vm-release.ts pins <manifest.json> <release>
//                                                 scripts/package.sh: the sha256 of the canary's
//                                                 manifest and of the stable one its promotion
//                                                 will write, for lib/release.json `vm_manifest`
//   bun scripts/vm-release.ts bundle-vz <vm dir> <platform> <to>
//                                                 scripts/package.sh: the manifest's mirab-vz,
//                                                 unpacked and checked, into a macOS archive
//   bun scripts/vm-release.ts check-pins <release dir> <version> [--require]
//                                                 release.yml / promote.yml: every archive in
//                                                 <release dir> pins <release dir>/vm/manifest.json
//
// The manifest is written before the archives are packaged (release.yml's
// vm-manifest job), so each archive pins it. Promotion rewrites only the
// `version` field; promotedVmManifest and vmManifestJson are the one way that
// happens, so the stable manifest's bytes are known, and pinned, at canary
// time. Nothing is rebuilt to promote (APS 9).
//
// `bun run vm:image` (scripts/build-vm-image.ts) builds the guest with the
// same recipe for a local install.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import pkg from '../package.json'
import {
  VM_PLATFORMS,
  vmManifestSchema,
  type VmFileEntry,
  type VmManifest,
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

/** The guest from the one recipe, into `<work>`: rootfs.ext4, the guest
 *  agent, and mirab's kernel for this architecture (Image on arm64; bzImage
 *  and vmlinux from one x86_64 compile). */
export function buildGuest(work: string) {
  run(['sh', join(ROOT, 'scripts/build-vm-guest.sh'), work])
}

/** Every platform's image this runner's architecture builds. */
async function build(arch: 'x64' | 'arm64', out: string) {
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
  const work = join(out, '.guest')
  buildGuest(work)
  const take = async (platform: VmPlatform, name: string, from: string) => {
    await mkdir(join(out, platform), { recursive: true })
    if (!existsSync(join(work, from)))
      throw new Error(`build-vm-guest.sh produced no ${from}`)
    // GNU cp keeps the rootfs sparse; on a Mac, an APFS clone does.
    run([
      'cp',
      process.platform === 'darwin' ? '-c' : '--sparse=always',
      join(work, from),
      join(out, platform, name),
    ])
  }
  if (arch === 'x64') {
    await take('linux-x64', 'vmlinux', 'vmlinux')
    await take('linux-x64', 'rootfs.ext4', 'rootfs.ext4')
    await take('darwin-x64', 'bzImage', 'bzImage')
    await take('darwin-x64', 'rootfs.ext4', 'rootfs.ext4')
  } else {
    await take('darwin-arm64', 'Image', 'Image')
    await take('darwin-arm64', 'rootfs.ext4', 'rootfs.ext4')
  }
}

/** A manifest's bytes, as every manifest is written: the canary's, and the
 *  stable one its promotion writes. Its sha256 is what an archive pins. */
export const vmManifestJson = (m: VmManifest) =>
  JSON.stringify(m, null, 2) + '\n'

/** The stable release's manifest: the canary's, naming `version`. */
export const promotedVmManifest = (canary: VmManifest, version: string) =>
  vmManifestSchema.parse({ ...canary, version })

const sha256 = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex')

/** The base version a canary promotes to (`0.2.3-canary-abc1234` → `0.2.3`). */
export const stableOf = (release: string) =>
  release.replace(/-canary-[0-9a-f]+$/, '')

/** What lib/release.json pins (`vm_manifest`): the sha256 of `bytes`, the
 *  manifest of `release`, and, for a canary, of the stable manifest its
 *  promotion will write. Refuses a manifest for another release, or one not
 *  written by vmManifestJson (its promoted bytes could not be foretold). */
export function vmManifestPins(
  bytes: Buffer,
  release: string,
): Record<string, string> {
  const manifest = vmManifestSchema.parse(JSON.parse(bytes.toString('utf8')))
  if (manifest.version !== release)
    throw new Error(
      `the VM manifest is for ${manifest.version}, not ${release}`,
    )
  if (vmManifestJson(manifest) !== bytes.toString('utf8'))
    throw new Error('the VM manifest is not as vm-release.ts writes it')
  const pins: Record<string, string> = { [release]: sha256(bytes) }
  const stable = stableOf(release)
  if (stable !== release)
    pins[stable] = sha256(vmManifestJson(promotedVmManifest(manifest, stable)))
  return pins
}

/** The manifest's mirab-vz for `platform`, unpacked to `to` (mode 755) and
 *  checked against the manifest first: the archive carries the bytes the
 *  manifest names. */
export async function bundleVz(dir: string, platform: VmPlatform, to: string) {
  const manifest = vmManifestSchema.parse(
    JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')),
  )
  const want = (
    manifest.platforms[platform] as Record<string, VmFileEntry> | undefined
  )?.vz
  if (!want)
    throw new Error(`the VM manifest lists no mirab-vz for ${platform}`)
  const got = await digest(join(dir, want.file))
  if (
    got.sha256 !== want.sha256 ||
    got.size !== want.size ||
    got.unpacked.sha256 !== want.unpacked.sha256 ||
    got.unpacked.size !== want.unpacked.size
  )
    throw new Error(`${want.file} is not the file the VM manifest names`)
  const part = `${to}.part`
  await pipeline(
    createReadStream(join(dir, want.file)),
    createGunzip(),
    createWriteStream(part, { mode: 0o755 }),
  )
  await chmod(part, 0o755)
  await rename(part, to)
}

/** The lib/release.json inside one archive. */
function stampIn(archive: string) {
  const name = archive
    .split('/')
    .pop()!
    .replace(/\.tar\.gz$/, '')
  const r = spawnSync('tar', ['-xzOf', archive, `${name}/lib/release.json`], {
    encoding: 'utf8',
    maxBuffer: 1 << 20,
  })
  if (r.status !== 0)
    throw new Error(`${archive} has no ${name}/lib/release.json: ${r.stderr}`)
  return JSON.parse(r.stdout) as { vm_manifest?: Record<string, string> }
}

/** Every mirab-<platform>.tar.gz in `dir` pins `<dir>/vm/manifest.json` for
 *  `version`. A release whose archives all carry no pins (packaged before
 *  pins) passes unless `require`; one where only some pin, or one whose pins
 *  leave out `version` or name another sha256, never does. */
export async function checkArchivePins(
  dir: string,
  version: string,
  require: boolean,
): Promise<string[]> {
  const sha = sha256(await readFile(join(dir, 'vm', 'manifest.json')))
  const archives = (await readdir(dir)).filter((n) =>
    /^mirab-.+\.tar\.gz$/.test(n),
  )
  if (archives.length === 0) throw new Error(`no mirab archives in ${dir}`)
  const stamps = archives
    .sort()
    .map((name) => ({ name, pins: stampIn(join(dir, name)).vm_manifest }))
  // One release is packaged once: all its archives pin, or none do.
  const unpinned = stamps.filter((s) => !s.pins).map((s) => s.name)
  if (unpinned.length > 0 && (require || unpinned.length < stamps.length))
    throw new Error(`${unpinned.join(', ')} pins no VM manifest`)
  const lines: string[] = []
  for (const { name, pins } of stamps) {
    if (!pins) {
      lines.push(`${name}: pins no VM manifest (packaged before pins)`)
      continue
    }
    if (pins[version] !== sha)
      throw new Error(
        `${name} pins ${pins[version] ?? 'nothing'} for ${version}'s VM manifest, which is ${sha}`,
      )
    lines.push(`${name}: pins ${version}'s VM manifest ${sha}`)
  }
  return lines
}

async function digest(path: string): Promise<VmFileEntry> {
  const packed = createHash('sha256'),
    unpacked = createHash('sha256')
  let unpackedSize = 0
  const tap = (hash: ReturnType<typeof createHash>, count?: true) =>
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk)
        if (count) unpackedSize += chunk.length
        done(null, chunk)
      },
    })
  const sink = new Transform({ transform: (_c, _e, done) => done() })
  sink.resume()
  await pipeline(
    createReadStream(path),
    tap(packed),
    createGunzip(),
    tap(unpacked, true),
    sink,
  )
  return {
    file: '',
    sha256: packed.digest('hex'),
    size: (await stat(path)).size,
    unpacked: { sha256: unpacked.digest('hex'), size: unpackedSize },
  }
}

/** `<dir>/manifest.json` for every complete platform under `<dir>`; refuses a partial one. */
export async function writeVmManifest(
  dir: string,
  o: { version?: string; commit?: string; require?: VmPlatform[] } = {},
): Promise<VmManifest> {
  const platforms: Record<string, Record<string, VmFileEntry>> = {}
  for (const [platform, roles] of Object.entries(VM_PLATFORMS)) {
    if (!existsSync(join(dir, platform))) {
      if (o.require?.includes(platform as VmPlatform))
        throw new Error(`no ${platform} image under ${dir}`)
      continue
    }
    platforms[platform] = {}
    for (const [role, name] of Object.entries(roles)) {
      const file = `${platform}/${name}.gz`
      if (!existsSync(join(dir, file)))
        throw new Error(`${platform} image is missing ${file}`)
      platforms[platform][role] = { ...(await digest(join(dir, file))), file }
    }
  }
  const manifest = vmManifestSchema.parse({
    version: o.version ?? pkg.version,
    protocol: GUEST_PROTOCOL,
    commit:
      o.commit ??
      spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout.trim(),
    platforms,
  })
  await writeFile(join(dir, 'manifest.json'), vmManifestJson(manifest))
  return manifest
}

/** A promotion (promote.yml): `<dir>` is a copy of the canary's vm/. Every
 *  file the canary's manifest lists must still be the bytes it recorded;
 *  then the manifest names the stable release, so a mirab or consumer at that
 *  version (latest.json) accepts it. Nothing is rebuilt. */
export async function promoteVmManifest(
  dir: string,
  version: string,
): Promise<VmManifest> {
  const path = join(dir, 'manifest.json')
  const canary = vmManifestSchema.parse(
    JSON.parse(await readFile(path, 'utf8')),
  )
  for (const files of Object.values(canary.platforms))
    for (const e of Object.values(files ?? {}) as (VmFileEntry | undefined)[]) {
      if (!e) continue
      const got = await digest(join(dir, e.file))
      if (
        got.sha256 !== e.sha256 ||
        got.size !== e.size ||
        got.unpacked.sha256 !== e.unpacked.sha256 ||
        got.unpacked.size !== e.unpacked.size
      )
        throw new Error(`${e.file} is not the file the canary recorded`)
    }
  const stable = promotedVmManifest(canary, version)
  await writeFile(path, vmManifestJson(stable))
  return stable
}

if (import.meta.main) {
  const [command, a, b] = process.argv.slice(2)
  try {
    if (command === 'build' && b && (a === 'x64' || a === 'arm64'))
      await build(a, resolve(b))
    else if (command === 'manifest' && a)
      console.log(
        JSON.stringify(
          await writeVmManifest(resolve(a), {
            // The release this manifest belongs to (its directory's name).
            version: b,
            require: Object.keys(VM_PLATFORMS) as VmPlatform[],
          }),
          null,
          2,
        ),
      )
    else if (command === 'promote' && a && b)
      console.log(
        JSON.stringify(await promoteVmManifest(resolve(a), b), null, 2),
      )
    else if (command === 'pins' && a && b)
      console.log(JSON.stringify(vmManifestPins(await readFile(a), b)))
    else if (
      command === 'bundle-vz' &&
      a &&
      (b === 'darwin-x64' || b === 'darwin-arm64') &&
      process.argv[5]
    )
      await bundleVz(resolve(a), b, resolve(process.argv[5]))
    else if (command === 'check-pins' && a && b)
      for (const line of await checkArchivePins(
        resolve(a),
        b,
        process.argv.slice(5).includes('--require'),
      ))
        console.log(line)
    else
      throw new Error(
        'usage: vm-release.ts build <x64|arm64> <out> | manifest <vm dir> [release] | promote <vm dir> <stable version> | pins <manifest.json> <release> | bundle-vz <vm dir> <darwin-x64|darwin-arm64> <to> | check-pins <release dir> <version> [--require]',
      )
  } catch (e) {
    console.error(`vm-release: ${(e as Error).message}`)
    process.exit(1)
  }
}
