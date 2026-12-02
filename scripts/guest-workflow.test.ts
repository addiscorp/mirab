// The release split (APS 29 as amended, 2 Dec): guest.yml builds, signs and
// publishes mirab-guest; release.yml builds mirab only. These read the
// workflows as GitHub does (YAML) and check what a careless edit would break:
// who holds the signing key, the order sign → upload → read back → latest,
// and that a mirab release no longer builds or pins an image.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
type Step = {
  name?: string
  uses?: string
  run?: string
  env?: Record<string, string>
}
type Job = { needs?: string[]; environment?: string; steps: Step[] }
type Workflow = {
  on: Record<string, any>
  concurrency?: any
  jobs: Record<string, Job>
}
const load = (name: string) =>
  Bun.YAML.parse(
    readFileSync(join(ROOT, '.github/workflows', name), 'utf8'),
  ) as Workflow
const text = (x: unknown) => JSON.stringify(x)

describe('guest.yml publishes mirab-guest', () => {
  const wf = load('guest.yml')

  test('runs on guest changes merged to main, after the daily check, and by hand; one at a time', () => {
    expect(wf.on.push.branches).toEqual(['main'])
    expect(wf.on.push.paths).toContain('guest-agent/**')
    expect(wf.on.workflow_run).toEqual({
      workflows: ['Check guest updates (daily)'],
      types: ['completed'],
    })
    // The daily check's workflow is named so.
    const daily = load('check-updates-daily.yml') as unknown as { name: string }
    expect(daily.name).toBe('Check guest updates (daily)')
    expect(wf.on).toHaveProperty('workflow_dispatch')
    expect(wf.concurrency).toEqual({
      group: 'mirab-guest',
      'cancel-in-progress': false,
    })
  })

  test('only the publish job, in the release environment, sees the signing key, and only its key check and sign step', () => {
    for (const [name, job] of Object.entries(wf.jobs))
      if (name !== 'publish')
        expect(text(job)).not.toContain('MIRAB_GUEST_SIGNING_KEY')
    const publish = wf.jobs.publish!
    expect(publish.environment).toBe('release')
    expect(
      publish.steps
        .filter((s) => text(s).includes('secrets.MIRAB_GUEST_SIGNING_KEY'))
        .map((s) => s.name),
    ).toEqual(['Keys are present', 'Sign the manifest'])
  })

  test('sign, then upload, then read back and verify, then move latest', () => {
    const steps = wf.jobs.publish!.steps
    const at = (pred: (s: Step) => boolean) => {
      const i = steps.findIndex(pred)
      expect(i).toBeGreaterThanOrEqual(0)
      return i
    }
    const sign = at((s) => !!s.run?.includes('vm-release.ts sign '))
    const fresh = at((s) => !!s.run?.includes('vm-release.ts check-latest'))
    const upload = at((s) => !!s.run?.includes('aws s3 sync "guest/'))
    const verify = at((s) => !!s.run?.includes('vm-release.ts verify served/'))
    const latest = at((s) => !!s.run?.includes('mirab-guest/latest.json" --'))
    expect(sign).toBeLessThan(upload)
    expect(fresh).toBeLessThan(upload)
    expect(upload).toBeLessThan(verify)
    expect(verify).toBeLessThan(latest)
    // Under mirab-guest/ in mirab-releases (APS 12), versions immutable.
    expect(steps[upload]!.run).toContain(
      's3://${R2_BUCKET_RELEASES}/mirab-guest/${V}/',
    )
    expect(steps[upload]!.run).toContain('immutable')
    expect(steps[latest]!.run).toContain('no-cache')
  })
})

describe('release.yml builds mirab only', () => {
  const wf = load('release.yml')

  test('no guest image is built, written or pinned by a mirab release', () => {
    const all = text(wf.jobs)
    for (const gone of [
      'vm-release.ts build',
      'vm-release.ts manifest',
      'check-pins',
      'vm/manifest.json',
      'guest-components.ts --publish',
    ])
      expect(all).not.toContain(gone)
    expect(Object.keys(wf.jobs).sort()).toEqual(
      ['package', 'publish', 'resolve', 'smoke', 'vz'].sort(),
    )
  })

  test('the macOS archives still carry the vz helper this run built, and smoke checks mirab uses it', () => {
    const pkg = wf.jobs.package!
    expect(pkg.needs).toContain('vz')
    expect(text(pkg.steps)).toContain('scripts/package.sh')
    expect(
      pkg.steps.find((s) => s.run?.startsWith('scripts/package.sh'))!.run,
    ).toMatch(/ dist vz$/)
    const smoke = text(wf.jobs.smoke!.steps)
    expect(smoke).toContain('scripts/check-packaged.ts')
    expect(smoke).toContain('com.apple.security.virtualization')
  })
})
