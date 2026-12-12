import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  INGRESS_GUEST_PORT,
  INGRESS_VSOCK_PORT,
  kernelCommandLine,
  planVzNetwork,
  vzAvailable,
  vzNetworkState,
  vzRunArgs,
} from './vz'

const filtered = { filtered: true },
  open = { filtered: false, reason: 'the vz pf anchor is not installed' }

describe('vz network: NAT only behind the pf anchor', () => {
  test('block never gets a network device', () => {
    expect(planVzNetwork('block', filtered).net).toBe('none')
    expect(planVzNetwork('block', open).net).toBe('none')
  })
  test('auto: NAT when the LAN is denied, otherwise no network and the fix', () => {
    expect(planVzNetwork('auto', filtered)).toEqual({
      net: 'nat',
      note: expect.stringContaining('LAN/host/metadata denied'),
    })
    const p = planVzNetwork('auto', open)
    expect(p.net).toBe('none')
    expect(p.note).toContain('mirab vm network setup')
  })
  test('allow without the filter is refused, never unfiltered NAT', () => {
    expect(() => planVzNetwork('allow', open)).toThrow(
      /set it up with: sudo ~\/.mirab\/bin\/mirab vm network setup/,
    )
    expect(planVzNetwork('allow', filtered).net).toBe('nat')
  })
})

describe('vz network marker', () => {
  test('absent marker: not filtered', () => {
    expect(vzNetworkState('/nonexistent/mirab/vz-network.json')).toEqual(open)
  })
  test('a marker the runner user could have written is not trusted', () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? '.', 'vzm-'))
    const m = join(dir, 'vz-network.json')
    writeFileSync(m, JSON.stringify({ version: 1, network: 'lan-denied' }))
    const s = vzNetworkState(m)
    // Root running the tests owns the file, so only assert for normal users.
    if (process.getuid?.() !== 0) {
      expect(s.filtered).toBe(false)
      expect(s.reason).toContain('not root-owned')
    }
  })
})

test('kernel command line: host time always, DHCP only with NAT', () => {
  const at = new Date('2026-10-09T12:00:00Z')
  const none = kernelCommandLine('none', at)
  expect(none).toContain('console=hvc0')
  expect(none).toContain('init=/init-mirab.sh')
  expect(none).toContain(`mirab.time=${at.getTime() / 1000}`)
  expect(none).not.toContain('mirab.net=')
  expect(kernelCommandLine('nat', at)).toContain('mirab.net=dhcp')
})

test('vz is never available off macOS', () => {
  expect(
    vzAvailable({ helper: 'true', kernel: '/', rootfs: '/' }, 'linux'),
  ).toBe(false)
})

describe('vzRunArgs: persistent stateDir share', () => {
  const base = {
    cfg: { kernel: '/k', vcpus: 2, memoryMiB: 1024 },
    root: '/r',
    uds: '/u',
    vmDir: '/d',
    net: 'none' as const,
    listen: [],
  }

  test('omits state share when stateDir is not set', () => {
    const bare = vzRunArgs({ ...base, share: null })
    expect(bare).not.toContain('--share')
    const workOnly = vzRunArgs({ ...base, share: '/d/work' })
    expect(workOnly.filter((a) => a === '--share')).toHaveLength(1)
    expect(workOnly).toContain('workspace=/d/work')
    expect(workOnly.some((a) => a.startsWith('state='))).toBe(false)
  })

  test('passes --share state=<stateDir> directly (uncloned), with or without workspace', () => {
    const stateOnly = vzRunArgs({
      ...base,
      share: null,
      stateDir: '/var/lib/mirab/gw-state',
    })
    expect(stateOnly.filter((a) => a === '--share')).toHaveLength(1)
    expect(stateOnly).toContain('state=/var/lib/mirab/gw-state')
    expect(stateOnly.some((a) => a.startsWith('workspace='))).toBe(false)

    const both = vzRunArgs({
      ...base,
      share: '/d/work',
      stateDir: '/var/lib/mirab/gw-state',
    })
    const shares = both.flatMap((a, i) =>
      a === '--share' ? [both[i + 1]] : [],
    )
    expect(shares).toEqual([
      'workspace=/d/work',
      'state=/var/lib/mirab/gw-state',
    ])
  })

  test('exports ingress guest and vsock ports', () => {
    expect(INGRESS_GUEST_PORT).toBe(8787)
    expect(INGRESS_VSOCK_PORT).toBe(9102)
  })
})
