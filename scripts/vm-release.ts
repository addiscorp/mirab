// mirab-guest, the published microVM guest image (src/isolation/guest-image.ts
// has its versions, layout and signature; src/isolation/image.ts reads it),
// all from the one recipe (guest-agent/rootfs.Dockerfile via
// scripts/build-vm-guest.sh). guest.yml builds each architecture on its own
// runner, gzips the files, and its publish job writes, signs and uploads the
// manifest:
//
//   bun scripts/vm-release.ts build x64 <out>     linux-x64 (vmlinux) and darwin-x64
//                                                 (bzImage): one kernel, one rootfs
//   bun scripts/vm-release.ts build arm64 <out>   darwin-arm64 (Image, arm64 rootfs)
//   scripts/build-vz-helper.sh                    mirab-vz for each Mac (macOS)
//   cargo build (guest-agent/, on Apple silicon)  mirab-guest-agent for macOS guests (darwin-arm64)
//   gzip -n <out>/<platform>/*                    what is uploaded
//   bun scripts/vm-release.ts version             a new version, v<MST date>-<epoch>, for now
//   bun scripts/vm-release.ts manifest <dir> <version>
//                                                 <dir>/manifest.json from <dir>/<platform>/*.gz
//   bun scripts/vm-release.ts sign <manifest.json> [--public-key <pem>]
//                                                 <manifest.json>.sig, with the PEM private key
//                                                 in MIRAB_GUEST_SIGNING_KEY; then checks it
//                                                 with mirab's own verifier and key
//   bun scripts/vm-release.ts verify <manifest.json> [--public-key <pem>]
//                                                 that check alone
//   bun scripts/vm-release.ts check-latest <latest.json> <version>
//                                                 guest.yml: `latest` only moves forward
//
// `bun run vm:image` (scripts/build-vm-image.ts) builds the guest with the
// same recipe for a local install.
import { createHash, createPrivateKey, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import {
  GUEST_MIN_MIRAB,
  GUEST_PUBLIC_KEY,
  guestLatestSchema,
  guestManifestJson,
  guestManifestSchema,
  guestVersion,
  guestVersionEpoch,
  keyFingerprint,
  verifyGuestSignature,
  type GuestFileEntry,
  type GuestManifest,
} from '../src/isolation/guest-image'
import { VM_PLATFORMS, type VmPlatform } from '../src/isolation/image'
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

/** The signature file for `manifest` (its exact bytes): base64 of the raw
 *  64-byte Ed25519 signature, one line (src/isolation/guest-image.ts
 *  parseSignature). `privateKeyPem` is PKCS#8, as `openssl genpkey
 *  -algorithm ed25519` writes it. */
export function signGuestManifest(
  manifest: Buffer,
  privateKeyPem: string,
): string {
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error(
      `the signing key is ${key.asymmetricKeyType}, not an Ed25519 key`,
    )
  return sign(null, manifest, key).toString('base64') + '\n'
}

/** `<manifest.json>.sig` verifies with `publicKeyPem` (mirab's own check),
 *  and the manifest parses: what guest.yml checks before uploading. */
export async function checkSignedManifest(
  path: string,
  publicKeyPem: string = GUEST_PUBLIC_KEY,
): Promise<GuestManifest> {
  const bytes = await readFile(path)
  const sig = await readFile(`${path}.sig`, 'utf8')
  if (!(await verifyGuestSignature(bytes, sig, publicKeyPem)))
    throw new Error(
      `${path}.sig does not verify with the mirab-guest key ${keyFingerprint(publicKeyPem)}`,
    )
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

async function digest(path: string): Promise<GuestFileEntry> {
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

/** `<dir>/manifest.json` for every complete platform under `<dir>`, naming
 *  `version`, this tree's guest protocol and GUEST_MIN_MIRAB; refuses a
 *  partial platform. */
export async function writeVmManifest(
  dir: string,
  o: {
    version: string
    commit?: string
    protocol?: number
    minMirab?: string
    require?: VmPlatform[]
  },
): Promise<GuestManifest> {
  const platforms: Record<string, Record<string, GuestFileEntry>> = {}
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
  const manifest = guestManifestSchema.parse({
    name: 'mirab-guest',
    version: o.version,
    protocol: o.protocol ?? GUEST_PROTOCOL,
    min_mirab: o.minMirab ?? GUEST_MIN_MIRAB,
    commit:
      o.commit ??
      spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout.trim(),
    platforms,
  })
  await writeFile(join(dir, 'manifest.json'), guestManifestJson(manifest))
  return manifest
}

if (import.meta.main) {
  const [command, a, b] = process.argv.slice(2)
  const flag = (name: string) => {
    const i = process.argv.indexOf(name)
    return i < 0 ? undefined : process.argv[i + 1]
  }
  const publicKey = async () => {
    const path = flag('--public-key')
    return path ? readFile(path, 'utf8') : GUEST_PUBLIC_KEY
  }
  try {
    if (command === 'build' && b && (a === 'x64' || a === 'arm64'))
      await build(a, resolve(b))
    else if (command === 'version') console.log(guestVersion())
    else if (command === 'manifest' && a && b)
      console.log(
        JSON.stringify(
          await writeVmManifest(resolve(a), {
            version: b,
            require: Object.keys(VM_PLATFORMS) as VmPlatform[],
          }),
          null,
          2,
        ),
      )
    else if (command === 'sign' && a) {
      // The key comes from the environment (guest.yml's release secret),
      // never a file or an argument.
      const pem = process.env.MIRAB_GUEST_SIGNING_KEY
      if (!pem)
        throw new Error(
          'MIRAB_GUEST_SIGNING_KEY (the PEM private key) is not set; Needs Sami: MIRAB_GUEST_SIGNING_KEY on addiscorp/mirab, environment release',
        )
      await writeFile(
        `${resolve(a)}.sig`,
        signGuestManifest(await readFile(resolve(a)), pem),
      )
      const m = await checkSignedManifest(resolve(a), await publicKey())
      console.log(
        `signed mirab-guest ${m.version}; it verifies with ${keyFingerprint(await publicKey())}`,
      )
    } else if (command === 'verify' && a) {
      const m = await checkSignedManifest(resolve(a), await publicKey())
      console.log(
        `mirab-guest ${m.version}: the signature verifies with ${keyFingerprint(await publicKey())}`,
      )
    } else if (command === 'check-latest' && a && b)
      checkLatestMoves(existsSync(a) ? await readFile(a, 'utf8') : undefined, b)
    else
      throw new Error(
        'usage: vm-release.ts build <x64|arm64> <out> | version | manifest <dir> <version> | sign <manifest.json> [--public-key <pem>] | verify <manifest.json> [--public-key <pem>] | check-latest <latest.json> <version>',
      )
  } catch (e) {
    console.error(`vm-release: ${(e as Error).message}`)
    process.exit(1)
  }
}
