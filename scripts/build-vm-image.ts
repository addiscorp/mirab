// Builds the microVM guest image from this checkout and installs it where the
// CLI looks (<config dir>/vm/, see vmImagePaths). One command, no root:
//   bun run vm:image [--config-dir <dir>]
// Needs Docker with BuildKit (rootfs) and network access (pinned downloads).
// The kernel is mirab's own (guest-agent/kernel-x86_64.config, the same
// compile vz boots on Intel Macs); the base rootfs is
// guest-agent/rootfs.Dockerfile, and each tool (bun, claude, codex) is a
// layer of its own from guest-agent/layers.Dockerfile, installed as
// <config dir>/vm/layers/<name>.sqfs and attached to every VM read-only.
// All come from scripts/build-vm-guest.sh, with the guest agent built from
// this checkout, so it always speaks this checkout's protocol.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { vmImagePaths } from '../src/isolation'
import { GUEST_PROTOCOL } from '../src/isolation/session'
import { kernelSpec, layerSpecs, loadGuestComponents } from './guest-components'
import { buildGuest, enableVm } from './vm-release'

const ROOT = resolve(import.meta.dir, '..')

function arg(name: string) {
  const i = process.argv.indexOf(name)
  return i < 0 ? undefined : process.argv[i + 1]
}
const configDir = resolve(
  arg('--config-dir') ?? join(homedir(), '.config', 'mirab'),
)
const paths = vmImagePaths(configDir)
const sha256 = (data: Uint8Array) =>
  createHash('sha256').update(data).digest('hex')
function fail(message: string): never {
  console.error(`vm:image: ${message}`)
  process.exit(1)
}

if (process.platform !== 'linux' || process.arch !== 'x64')
  fail('the Firecracker guest image is x86_64 Linux; build it on that host')
await mkdir(join(configDir, 'vm'), { recursive: true, mode: 0o700 })
const work = await mkdtemp(join(configDir, 'vm', '.build-'))
// The kernel changes only with its config or version, so a compile is kept
// under their hash and reused; the rootfs is built fresh each time.
const kernel = kernelSpec(loadGuestComponents())
const kernelKey = sha256(
  Buffer.concat([
    await readFile(join(ROOT, 'guest-agent/kernel-x86_64.config')),
    Buffer.from(`kernel=${kernel.version}\nkernel_sha256=${kernel.sha256}`),
  ]),
).slice(0, 16)
const kernelCache = join(configDir, 'vm', `kernel-${kernelKey}`)
const KERNEL_FILES = ['bzImage', 'vmlinux', 'bzImage.config']
let failure: string | undefined
try {
  if (KERNEL_FILES.every((f) => existsSync(join(kernelCache, f))))
    for (const f of KERNEL_FILES)
      await copyFile(join(kernelCache, f), join(work, f))
  // Kernel and rootfs: the one recipe the release uses, then swapped in atomically.
  try {
    buildGuest(work)
  } catch (e) {
    failure = (e as Error).message
    throw e
  }
  await mkdir(kernelCache, { recursive: true, mode: 0o700 })
  for (const f of KERNEL_FILES)
    await copyFile(join(work, f), join(kernelCache, f))
  const vm = join(configDir, 'vm')
  await rename(join(work, 'vmlinux'), join(vm, 'vmlinux'))
  await rename(join(work, 'rootfs.ext4'), join(vm, 'rootfs.ext4'))
  // Each layer under its own name; a VM attaches the ones the record lists.
  await mkdir(join(vm, 'layers'), { recursive: true, mode: 0o700 })
  const layers = []
  for (const l of layerSpecs(loadGuestComponents())) {
    const path = join(vm, 'layers', `${l.name}.sqfs`)
    await rename(join(work, 'layers', `${l.name}.sqfs`), path)
    layers.push({ name: l.name, path, sha256: sha256(await readFile(path)) })
  }

  const commit = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  }).stdout.trim()
  const manifest = {
    protocol: GUEST_PROTOCOL,
    agent: /^version = "(.+)"$/m.exec(
      readFileSync(join(ROOT, 'guest-agent/Cargo.toml'), 'utf8'),
    )?.[1],
    commit,
    kernel: {
      path: join(vm, 'vmlinux'),
      sha256: sha256(await readFile(join(vm, 'vmlinux'))),
    },
    rootfs: {
      path: join(vm, 'rootfs.ext4'),
      sha256: sha256(await readFile(join(vm, 'rootfs.ext4'))),
    },
    layers,
    built: new Date().toISOString(),
  }
  // Written whole, then renamed: a cut record reads as no image at all.
  const record = join(configDir, 'vm', 'image.json')
  await writeFile(`${record}.tmp`, JSON.stringify(manifest, null, 2) + '\n')
  await rename(`${record}.tmp`, record)

  // isolation.json: enable `vm` with the default paths unless the owner set it up already.
  const isolation = join(configDir, 'isolation.json')
  if (await enableVm(configDir))
    console.error(`vm:image: enabled vm in ${isolation}`)
  else {
    const current = JSON.parse(await readFile(isolation, 'utf8'))
    for (const [key, file] of [
      ['kernel', 'vmlinux'],
      ['rootfs', 'rootfs.ext4'],
    ] as const)
      if (current.vm[key] && resolve(current.vm[key]) !== join(vm, file))
        console.error(
          `vm:image: note: ${isolation} sets vm.${key} to ${current.vm[key]}; remove it to use ${join(vm, file)}`,
        )
  }
  console.log(JSON.stringify(manifest, null, 2))
} catch (e) {
  failure ??= (e as Error).message
} finally {
  // Whatever happened, the build's scratch (hundreds of MB) goes.
  await rm(work, { recursive: true, force: true })
}
if (failure) fail(failure)
