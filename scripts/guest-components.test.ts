import { describe, expect, test } from 'bun:test'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  checkConsistency,
  dockerBuildArgs,
  kernelSpec,
  loadGuestComponents,
} from './guest-components'

const ROOT = join(import.meta.dir, '..')
const tmpRoot = join(ROOT, '.tmp')

describe('guest-agent/components.json inventory', () => {
  test('validates cleanly and stays consistent with Cargo.toml and rootfs.Dockerfile', () => {
    expect(() => checkConsistency(ROOT)).not.toThrow()
    const inv = loadGuestComponents()
    const args = dockerBuildArgs(inv)
    expect(args.BASE_IMAGE).toBe('ubuntu:24.04')
    expect(args.BASE_PACKAGES).toContain('ca-certificates')
    expect(args.BUN_VERSION).toBe('1.4.3')
    expect(args.NODE_VERSION).toBe('24.21.0')
    expect(args.CLAUDE_CODE_VERSION).toBe('2.1.310')

    const kernel = kernelSpec(inv)
    expect(kernel.version).toBe('6.12.112')
    expect(kernel.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  test('rejects a component placed in the wrong update lane', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-lane-'))
    const inv = loadGuestComponents()
    const broken = structuredClone(inv)
    broken.components.find((c) => c.id === 'bun')!.lane = 'daily'
    const p = join(dir, 'components.json')
    writeFileSync(p, JSON.stringify(broken, null, 2))
    expect(() => loadGuestComponents(p)).toThrow(/expected 'hourly'/)
  })

  test('rejects hardcoded ARG defaults in rootfs.Dockerfile', () => {
    mkdirSync(tmpRoot, { recursive: true })
    const dir = mkdtempSync(join(tmpRoot, 'inv-drift-'))
    mkdirSync(join(dir, 'guest-agent'), { recursive: true })
    for (const f of ['components.json', 'Cargo.toml', 'rootfs.Dockerfile']) {
      cpSync(join(ROOT, 'guest-agent', f), join(dir, 'guest-agent', f))
    }
    const dfPath = join(dir, 'guest-agent/rootfs.Dockerfile')
    const df = readFileSync(dfPath, 'utf8').replace(
      'ARG BUN_VERSION',
      'ARG BUN_VERSION=1.4.3',
    )
    writeFileSync(dfPath, df)
    expect(() => checkConsistency(dir)).toThrow(/must not hardcode default/)
  })
})
