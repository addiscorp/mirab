// VM start options for CI runners: no host share, a bigger root disk, and no
// guest-to-host ports. The live checks are in src/runner-vm.e2e.test.ts.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { growDisk, startFirecracker, vsockMembers } from './firecracker'
import { GUEST_TO_HOST_PORTS, INGRESS_VSOCK_PORT, vzRunArgs } from './vz'

const cfg = { kernel: '/k', vcpus: 2, memoryMiB: 1024 }
const args = (share: string | null, listen: number[]) =>
  vzRunArgs({
    cfg,
    root: '/r',
    uds: '/u',
    vmDir: '/d',
    share,
    net: 'nat',
    listen,
  })

test('vz: no work directory means no share device at all', () => {
  expect(args('/d/work', GUEST_TO_HOST_PORTS)).toContain('workspace=/d/work')
  const bare = args(null, GUEST_TO_HOST_PORTS)
  expect(bare).not.toContain('--share')
  expect(bare.some((a) => a.startsWith('workspace='))).toBe(false)
})

test('vz: an empty listen list forwards no guest-to-host port', () => {
  expect(
    args(null, GUEST_TO_HOST_PORTS).filter((a) => a === '--listen'),
  ).toHaveLength(GUEST_TO_HOST_PORTS.length)
  expect(args(null, [])).not.toContain('--listen')
})

test('a guest path with no work directory is the path itself', () => {
  const none = vsockMembers(async () => ({}) as never, '/u', null, [])
  expect(none.guestPath('/home/runner/x')).toBe('/home/runner/x')
  const work = vsockMembers(async () => ({}) as never, '/u', '/host/w', [])
  expect(work.guestPath('/host/w/a.txt')).toBe('/workspace/a.txt')
})

test('a root disk grows sparse to the size asked, and never shrinks', async () => {
  const dir = await mkdtemp(join(resolve('.tmp'), 'grow-'))
  try {
    const disk = join(dir, 'root.img')
    await writeFile(disk, Buffer.alloc(1024 * 1024))
    await growDisk(disk, 2)
    const st = await stat(disk)
    expect(st.size).toBe(2 * 1024 ** 3)
    // Sparse: the 2 GiB file uses about the 1 MiB written, not 2 GiB of disk.
    expect(st.blocks * 512).toBeLessThan(64 * 1024 * 1024)
    await growDisk(disk, 2) // same size: nothing to do
    await expect(growDisk(disk, 1)).rejects.toThrow(/never shrinks/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('vz: a macOS guest boots from its platform files, with no kernel or command line', () => {
  const mac = vzRunArgs({
    cfg: { ...cfg, macos: '/d/macos' },
    root: '/r',
    uds: '/u',
    vmDir: '/d',
    share: null,
    net: 'nat',
    listen: [],
  })
  expect(mac.slice(0, 3)).toEqual(['run', '--macos', '/d/macos'])
  expect(mac).not.toContain('--kernel')
  expect(mac).not.toContain('--cmdline')
  expect(mac[mac.indexOf('--rootfs') + 1]).toBe('/r')
  // Linux keeps its kernel and command line.
  const linux = args(null, [])
  expect(linux).toContain('--kernel')
  expect(linux).not.toContain('--macos')
})

test('vz: each tool layer is one more disk after the root, read-only in the helper; a VM with none gets none', () => {
  const none = args(null, [])
  expect(none).not.toContain('--disk')
  const layered = vzRunArgs({
    cfg,
    root: '/r',
    disks: ['/store/a-bun.sqfs', '/store/b-codex.sqfs'],
    uds: '/u',
    vmDir: '/d',
    share: null,
    net: 'none',
    listen: [],
  })
  const at = layered.indexOf('--rootfs')
  // The root first (the guest's /dev/vda), then the layers in order.
  expect(layered.slice(at, at + 6)).toEqual([
    '--rootfs',
    '/r',
    '--disk',
    '/store/a-bun.sqfs',
    '--disk',
    '/store/b-codex.sqfs',
  ])
  // The helper attaches every --disk read-only: a layer is the same file
  // for every VM, and none may write it.
  const swift = readFileSync(resolve('vz/mirab-vz.swift'), 'utf8')
  expect(swift).toMatch(
    /for path in o\.disks \{[\s\S]{0,200}VZDiskImageStorageDeviceAttachment\(url: URL\(fileURLWithPath: path\), readOnly: true\)/,
  )
  // Multiple --share flags attach one VZVirtioFileSystemDeviceConfiguration per share.
  expect(swift).toContain('var shares: [(tag: String, dir: String)] = []')
  expect(swift).toContain('o.shares.map')
})

test('connectGuest dials the vsock UDS with CONNECT <port>\\n and streams raw bytes', async () => {
  const sockDir = await mkdtemp(join(tmpdir(), 'mirab-cg-'))
  const uds = join(sockDir, 'v')
  const dialed: string[] = []
  const server = createServer((conn) => {
    let head = ''
    conn.on('data', (chunk) => {
      if (head !== '\n') {
        head += chunk.toString()
        const nl = head.indexOf('\n')
        if (nl < 0) return
        const line = head.slice(0, nl)
        dialed.push(line)
        const port = line.slice('CONNECT '.length)
        const rest = head.slice(nl + 1)
        head = '\n'
        if (port === '9999') {
          conn.end('ERR refused\n')
          return
        }
        conn.write(`OK ${port}\n`)
        if (rest) conn.write(`echo:${rest}`)
      } else {
        conn.write(`echo:${chunk.toString()}`)
      }
    })
  })
  await new Promise<void>((r) => server.listen(uds, r))
  try {
    const members = vsockMembers(async () => ({}) as never, uds, null, [])
    const ch = await members.connectGuest!(INGRESS_VSOCK_PORT)
    const reply = await new Promise<string>((resolveReply) => {
      ch.onData((c) => resolveReply(c.toString()))
      ch.write(Buffer.from('GET / HTTP/1.1\r\n\r\n'))
    })
    ch.close()
    expect(dialed).toEqual([`CONNECT ${INGRESS_VSOCK_PORT}`])
    expect(reply).toBe('echo:GET / HTTP/1.1\r\n\r\n')
    await expect(members.connectGuest!(9999)).rejects.toThrow(/vsock refused/)
  } finally {
    server.close()
    await rm(sockDir, { recursive: true, force: true })
  }
})

test('startFirecracker rejects stateDir clearly until supported', async () => {
  await expect(
    startFirecracker(
      {
        firecracker: 'firecracker',
        kernel: '/k',
        rootfs: '/r',
        memoryMiB: 256,
        vcpus: 1,
        port: 9002,
        egress: 'block',
      },
      null,
      '/nonexistent/vm-dir',
      () => {},
      { stateDir: '/var/lib/mirab/state' },
    ),
  ).rejects.toThrow(/stateDir.*not yet supported on Firecracker/)
})
