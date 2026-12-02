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
type Job = {
  needs?: string[]
  environment?: string
  if?: string
  env?: Record<string, string>
  steps: Step[]
}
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
      branches: ['main'],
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

  test('publish signs, checks the version is new (head-object), uploads, reads back and verifies; it moves no pointer', () => {
    const steps = wf.jobs.publish!.steps
    const at = (pred: (s: Step) => boolean) => {
      const i = steps.findIndex(pred)
      expect(i).toBeGreaterThanOrEqual(0)
      return i
    }
    const sign = at((s) => !!s.run?.includes('vm-release.ts sign '))
    const fresh = at((s) => !!s.run?.includes('s3api head-object'))
    const upload = at((s) => !!s.run?.includes('aws s3 sync "guest/'))
    const verify = at((s) => !!s.run?.includes('vm-release.ts verify served/'))
    expect(sign).toBeLessThan(upload)
    expect(fresh).toBeLessThan(upload)
    expect(upload).toBeLessThan(verify)
    // An aws failure is not "not published": only a 404 is.
    expect(steps[fresh]!.run).not.toContain('s3 ls')
    expect(steps[fresh]!.run).toMatch(/404/)
    expect(steps[upload]!.run).toContain(
      's3://${R2_BUCKET_RELEASES}/mirab-guest/${V}/',
    )
    expect(steps[upload]!.run).toContain('immutable')
    expect(text(steps)).not.toContain('latest.json" --')
  })

  test('the pointers move only after the boot job installed the version by name and ran the live VM tests', () => {
    const boot = wf.jobs.boot!
    expect(boot.needs).toEqual(['publish'])
    expect(text(boot)).not.toContain('secrets.')
    const install = boot.steps.findIndex((s) =>
      s.run?.includes(
        'vm-release.ts install "${{ needs.publish.outputs.version }}"',
      ),
    )
    const live = boot.steps.findIndex((s) => s.run?.includes('.e2e.test.ts'))
    expect(install).toBeGreaterThanOrEqual(0)
    expect(live).toBeGreaterThan(install)
    const latest = wf.jobs.latest!
    expect(latest.needs).toEqual(['publish', 'boot'])
    const moves = latest.steps.find((s) => s.name === 'Point them at it')!.run!
    expect(moves).toContain(
      'protocol-${{ needs.publish.outputs.protocol }}/latest.json',
    )
    expect(moves).toContain('no-cache')
    // Forward in time and in history, for each pointer, before it moves.
    const check = latest.steps.findIndex((s) =>
      s.run?.includes('vm-release.ts check-latest'),
    )
    expect(check).toBeGreaterThanOrEqual(0)
    expect(check).toBeLessThan(
      latest.steps.findIndex((s) => s.name === 'Point them at it'),
    )
    expect(latest.steps[check]!.run).toContain(
      '--manifest current-manifest.json --commit "$GITHUB_SHA"',
    )
  })

  test('only main publishes; the daily rebuild follows only a successful daily check on main', () => {
    for (const job of ['publish', 'latest'])
      expect(wf.jobs[job]!.if).toContain("github.ref == 'refs/heads/main'")
    expect(wf.on.workflow_run.branches).toEqual(['main'])
    expect(wf.jobs.resolve!.if).toContain(
      "github.event.workflow_run.conclusion == 'success'",
    )
    expect(wf.jobs.resolve!.if).toContain("github.ref == 'refs/heads/main'")
  })
})

describe('every job that holds a key runs only the Bun it checked', () => {
  for (const file of ['guest.yml', 'release.yml', 'promote.yml']) {
    const wf = load(file)
    test(`${file}: no job-level secrets; pinned Bun by sha256, run by its path`, () => {
      for (const [name, job] of Object.entries(wf.jobs)) {
        // Keys only in the steps that use them.
        expect(text(job.env ?? {})).not.toContain('secrets.')
        if (!text(job).includes('secrets.')) continue
        const steps = job.steps
        expect(
          steps.some((s) => s.uses?.startsWith('oven-sh/setup-bun@')),
        ).toBe(false)
        expect(text(steps)).not.toContain('~/.bun')
        const pin = steps.findIndex((s) =>
          s.run?.includes('scripts/pinned-bun.sh "$RUNNER_TEMP/bun"'),
        )
        expect({ job: name, pin: pin >= 0 }).toEqual({ job: name, pin: true })
        for (const [i, s] of steps.entries()) {
          // No bare `bun` command: only "$BUN", after the pinned one is in.
          expect({
            job: name,
            step: s.name ?? s.run,
            bare: /(^|[\s;&|(!])bun\s/m.test(s.run ?? ''),
          }).toEqual({ job: name, step: s.name ?? s.run, bare: false })
          if (s.run?.includes('"$BUN"')) expect(i).toBeGreaterThan(pin)
        }
      }
    })
  }

  test('pinned-bun.sh checks the download against the pinned sha256 before it runs it', () => {
    const script = readFileSync(join(ROOT, 'scripts/pinned-bun.sh'), 'utf8')
    const check = script.indexOf('[ "$got" = "$want" ]')
    expect(check).toBeGreaterThan(0)
    expect(script.indexOf('"$dir/bun" --version')).toBeGreaterThan(check)
    expect(script).toContain('guest-agent/components.json')
  })

  test("release.yml's package job stamps the verified mirab-guest floor", () => {
    const pkg = load('release.yml').jobs.package!
    const run = pkg.steps.find((s) =>
      s.run?.includes('scripts/package.sh'),
    )!.run!
    expect(run).toContain('"$BUN" scripts/vm-release.ts floor')
    expect(run).toMatch(/scripts\/package\.sh .* dist vz "\$floor"/)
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
      pkg.steps.find((s) => s.run?.includes('scripts/package.sh'))!.run,
    ).toMatch(/ dist vz "\$floor"/)
    const smoke = text(wf.jobs.smoke!.steps)
    expect(smoke).toContain('scripts/check-packaged.ts')
    expect(smoke).toContain('com.apple.security.virtualization')
  })
})
