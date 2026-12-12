// The tool layers in a real VM (APS 29 §1-2): the host attaches each layer
// as a read-only disk, the guest's init (guest-agent/layers.sh) mounts it at
// /opt/tools/<name> under a tmpfs overlay and links its commands and
// settings, and nothing a program does in the VM reaches the layer itself.
// Needs a layered VM guest image described in $TEST_VM_CONFIG_DIR (docs/VM.md).
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { layerSpecs, loadGuestComponents } from '../../scripts/guest-components'
import { loadHostConfig, startVm } from './index'
import type { Isolation } from './session'

const testConfig = process.env.TEST_VM_CONFIG_DIR

async function sh(iso: Isolation, cmd: string) {
  const lines: string[] = []
  const code = await iso.exec(['sh', '-c', cmd], {
    cwd: '/',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onLine: async (l) => void lines.push(l),
  })
  return { code, out: lines.join('\n') }
}
const sha256 = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

describe.skipIf(!testConfig)('tool layers in a VM, live', () => {
  test('each layer is a read-only disk mounted at /opt/tools/<name>; its commands and settings are linked; writes go to a tmpfs upper and never to the layer', async () => {
    const host = await loadHostConfig(testConfig!)
    const layers = host.vm!.layers ?? []
    const names = layerSpecs(loadGuestComponents()).map((l) => l.name)
    // The image under test has every layer of the inventory.
    expect(layers.map((l) => l.name).sort()).toEqual([...names].sort())
    const before = await Promise.all(layers.map((l) => sha256(l.path)))

    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'layers-vm-'))
    const work = join(base, 'w')
    await mkdir(work)
    const iso = await startVm(
      { ...host.vm!, egress: 'block' },
      work,
      join(base, 'vm'),
    )
    try {
      for (const name of names) {
        // An overlay at /opt/tools/<name>: the lower is the layer's own
        // squashfs mount, the upper a directory in /run (a tmpfs).
        const mount = await sh(
          iso,
          `grep " /opt/tools/${name} overlay " /proc/mounts`,
        )
        expect(mount.code).toBe(0)
        const lower = /lowerdir=([^,\s]+)/.exec(mount.out)![1]!
        expect(lower).toMatch(/^\/run\/mirab\/layers\/vd[b-z]$/)
        expect(mount.out).toContain(`upperdir=/run/mirab/upper/${name}/upper`)
        const dev = `/dev/${lower.split('/').pop()}`
        expect(
          (await sh(iso, `grep "^${dev} ${lower} squashfs ro" /proc/mounts`))
            .code,
        ).toBe(0)
        expect((await sh(iso, `cat ${lower}/.mirab/name`)).out).toBe(name)
        // The disk itself is read-only: the host attached it so, and even
        // root in the guest cannot write to the device or its filesystem.
        expect(
          (await sh(iso, `cat /sys/block/${dev.split('/').pop()}/ro`)).out,
        ).toBe('1')
        expect((await sh(iso, `touch ${lower}/x 2>&1`)).out).toMatch(
          /Read-only file system/,
        )
        expect(
          (
            await sh(
              iso,
              `dd if=/dev/zero of=${dev} bs=4096 count=1 2>&1; echo "dd=$?"`,
            )
          ).out,
        ).not.toContain('dd=0')
        // A write under /opt/tools/<name> works, and lands in the upper.
        const write = await sh(
          iso,
          `echo scribble > /opt/tools/${name}/written-in-the-vm && rm /opt/tools/${name}/.mirab/name && ls /run/mirab/upper/${name}/upper && cat ${lower}/.mirab/name && test ! -e ${lower}/written-in-the-vm`,
        )
        expect(write.code).toBe(0)
        expect(write.out).toContain('written-in-the-vm')
        expect(write.out).toContain(name)
      }
      // The commands are on PATH through each layer's own links, and each
      // CLI's "no self-update" setting is the layer's own, at /etc/<name>
      // (Claude Code reads /etc/claude-code, which the base names for it).
      const links = await sh(
        iso,
        [
          'readlink /usr/local/bin/bun /usr/local/bin/workerd /usr/local/bin/claude /usr/local/bin/codex',
          'readlink /etc/claude /etc/codex /etc/claude-code',
          'bun --version',
          'workerd --version',
          'cat /etc/codex/config.toml /etc/claude-code/managed-settings.json',
          'cat /run/mirab/mounted | sort | tr "\\n" " "',
        ].join('; '),
      )
      expect(links.out.split('\n').slice(0, 7)).toEqual([
        '/opt/tools/bun/.mirab/bin/bun',
        '/opt/tools/workerd/.mirab/bin/workerd',
        '/opt/tools/claude/.mirab/bin/claude',
        '/opt/tools/codex/.mirab/bin/codex',
        '/opt/tools/claude/.mirab/etc',
        '/opt/tools/codex/.mirab/etc',
        'claude',
      ])
      expect(links.out).toContain('check_for_update_on_startup = false')
      expect(links.out).toContain('"DISABLE_AUTOUPDATER": "1"')
      expect(links.out).toContain([...names].sort().join(' '))
      // The guest agent is the base's own file, not a link a layer made.
      expect(
        (
          await sh(
            iso,
            'test -f /usr/local/bin/mirab-guest-agent && ! test -L /usr/local/bin/mirab-guest-agent',
          )
        ).code,
      ).toBe(0)
      // The work directory is still the work directory, not a layer.
      expect((await sh(iso, 'grep -c " /workspace " /proc/mounts')).out).toBe(
        '1',
      )
    } finally {
      await iso.close()
      await rm(base, { recursive: true, force: true })
    }
    // On the host, every layer file is byte for byte what it was.
    expect(await Promise.all(layers.map((l) => sha256(l.path)))).toEqual(before)
  }, 180_000)

  test('a layer the guest cannot mount fails the VM start, by name: never a VM quietly without its tool, and never a layer taken for the work drive', async () => {
    const host = await loadHostConfig(testConfig!)
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'layers-vm-'))
    const work = join(base, 'w')
    await mkdir(work)
    await writeFile(join(work, 'here.txt'), 'the work directory\n')
    // Squashfs's magic and nothing behind it (a damaged download would not
    // get this far; a damaged store file could), and a file that is no
    // layer at all.
    const damaged = join(base, 'damaged.sqfs')
    await writeFile(
      damaged,
      Buffer.concat([Buffer.from('hsqs'), Buffer.alloc(1024 * 1024 - 4, 7)]),
    )
    const noise = join(base, 'noise.sqfs')
    await writeFile(noise, Buffer.alloc(1024 * 1024, 9))
    try {
      for (const [name, path] of [
        ['damaged', damaged],
        ['noise', noise],
      ] as const)
        await expect(
          startVm(
            {
              ...host.vm!,
              layers: [...(host.vm!.layers ?? []), { name, path }],
              egress: 'block',
            },
            work,
            join(base, `vm-${name}`),
          ),
        ).rejects.toThrow(
          new RegExp(`the guest did not mount the tool layer ${name}:`),
        )
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  }, 180_000)

  test('a VM given no layers boots the base alone: no tool, no Bun', async () => {
    const host = await loadHostConfig(testConfig!)
    await mkdir(resolve('.tmp'), { recursive: true })
    const base = await mkdtemp(join(resolve('.tmp'), 'layers-vm-'))
    const work = join(base, 'w')
    await mkdir(work)
    const iso = await startVm(
      { ...host.vm!, layers: [], egress: 'block' },
      work,
      join(base, 'vm'),
    )
    try {
      const r = await sh(
        iso,
        'ls -A /opt/tools | wc -l; for c in bun workerd claude codex; do command -v $c >/dev/null && echo "has $c"; done; grep -c " /workspace " /proc/mounts',
      )
      expect(r.out).toBe('0\n1')
    } finally {
      await iso.close()
      await rm(base, { recursive: true, force: true })
    }
  }, 120_000)
})
