// The release split (APS 29 as amended, 2 Dec): guest.yml builds, signs and
// publishes mirab-guest; release.yml builds mirab only. These read the
// workflows as GitHub does (YAML) and check what a careless edit would break:
// that only our signer signs (post-quantum, its keys never a secret), the
// order sign → verify → upload → read back → latest, and that a mirab
// release no longer builds or pins an image.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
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
  'runs-on'?: unknown
  concurrency?: unknown
  outputs?: Record<string, string>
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

  test('no signing key is a secret anywhere, and nothing is Ed25519', () => {
    for (const f of readdirSync(join(ROOT, '.github/workflows'))) {
      const body = readFileSync(join(ROOT, '.github/workflows', f), 'utf8')
      expect({ f, key: body.includes('MIRAB_GUEST_SIGNING_KEY') }).toEqual({
        f,
        key: false,
      })
      expect({ f, ed: /ed25519/i.test(body) }).toEqual({ f, ed: false })
      // Files between jobs go through R2 staging or job outputs.
      expect({ f, art: /(upload|download)-artifact/.test(body) }).toEqual({
        f,
        art: false,
      })
    }
  })

  test('only the sign job signs: on our signer, in guest-release, one at a time, through sudo as pq-signer, with no argument and no secret', () => {
    const sign = wf.jobs.sign!
    expect(sign['runs-on']).toEqual(['self-hosted', 'mirab-signer'])
    expect(sign.environment).toBe('guest-release')
    expect(sign.if).toContain("github.ref == 'refs/heads/main'")
    expect(sign.concurrency).toEqual({
      group: 'mirab-signer',
      'cancel-in-progress': false,
    })
    expect(sign.needs).toEqual(['manifest'])
    expect(text(sign)).not.toContain('secrets.')
    // No path comes from anywhere but pq-sign itself.
    expect(text(sign)).not.toContain('vars.')
    expect(text(sign)).not.toContain('--key-dir')
    expect(text(sign)).not.toContain('--state')
    const steps = sign.steps
    const i = (pred: (s: Step) => boolean) => steps.findIndex(pred)
    const pin = i((s) => !!s.run?.includes('tools/pq-sign/release.json'))
    const envelope = i((s) => !!s.run?.includes('signed.json'))
    const run = i((s) => !!s.run?.includes('sudo -n -u pq-signer'))
    expect(pin).toBeGreaterThanOrEqual(0)
    expect(steps[pin]!.run).toContain(
      'shasum -a 256 /usr/local/libexec/pq-sign',
    )
    expect(steps[pin]!.run).toContain('[ "$got" = "$want" ]')
    // What is already released is read before signing: rewind detection,
    // from the records (released/<version>/) and the protocol's latest.
    expect(envelope).toBeGreaterThan(pin)
    expect(steps[envelope]!.run).toContain('ledger="$base/released/$LMS_KEY"')
    expect(steps[envelope]!.run).toContain("printf 'published %s %s\\n'")
    expect(run).toBeGreaterThan(envelope)
    // Exactly the sudoers command, no arguments; stdin in, stdout out.
    expect(steps[run]!.run).toContain(
      'sudo -n -u pq-signer /usr/local/libexec/pq-sign sign < "$RUNNER_TEMP/sign/envelope" > "$RUNNER_TEMP/sign/sigs.json"',
    )
    // The manifest arrives as the manifest job's output, checked against
    // its sha256; the signatures leave as this job's outputs.
    expect(text(steps)).toContain('needs.manifest.outputs.manifest_sha256')
    expect(sign.outputs).toEqual({
      lms: '${{ steps.sign.outputs.lms }}',
      mldsa87: '${{ steps.sign.outputs.mldsa87 }}',
      leaf: '${{ steps.sign.outputs.leaf }}',
      lms_key: '${{ steps.sign.outputs.lms_key }}',
    })
    // No other job runs pq-sign or reaches the signer.
    for (const [name, job] of Object.entries(wf.jobs))
      if (name !== 'sign') {
        expect(text(job)).not.toContain('mirab-signer')
        expect(text(job)).not.toContain('pq-sign sign')
      }
  })

  test('every released leaf is recorded publicly before any upload, whatever happens after', () => {
    const record = wf.jobs.record!
    expect(record.needs).toEqual(['manifest', 'sign'])
    // always(): a failure or cancellation elsewhere doesn't skip it, as long
    // as a signature was made.
    expect(record.if).toContain('always()')
    expect(record.if).toContain("needs.sign.outputs.leaf != ''")
    expect(record.if).toContain("github.ref == 'refs/heads/main'")
    const run = text(record.steps)
    expect(run).toContain('mirab-guest/released/${LMS_KEY}/${V}')
    expect(run).toContain('mirab-guest/signed-${LMS_KEY}.json')
    expect(run).toContain('needs.sign.outputs.lms')
    expect(run).toContain('needs.sign.outputs.mldsa87')
    // Publishing waits for the record; it no longer writes signed.json.
    expect(wf.jobs.publish!.needs).toContain('record')
    expect(text(wf.jobs.publish!.steps)).not.toContain('signed.json')
  })

  test("publish checks both signatures with mirab's keys, checks the version is new (head-object), uploads, reads back and verifies; it moves no pointer", () => {
    const publish = wf.jobs.publish!
    expect(publish.needs).toEqual(['manifest', 'sign', 'record'])
    const steps = publish.steps
    const at = (pred: (s: Step) => boolean) => {
      const i = steps.findIndex(pred)
      expect(i).toBeGreaterThanOrEqual(0)
      return i
    }
    const sign = at(
      (s) =>
        !!s.run?.includes('vm-release.ts verify "guest/${V}/manifest.json"'),
    )
    expect(steps[sign]!.env).toMatchObject({
      SIG_LMS: '${{ needs.sign.outputs.lms }}',
      SIG_MLDSA87: '${{ needs.sign.outputs.mldsa87 }}',
    })
    // No --keys: the keys in mirab's source, the ones every mirab checks.
    expect(steps[sign]!.run).not.toContain('--keys')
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
    expect(latest.needs).toEqual(['publish', 'boot', 'boot-arm64'])
    // Apple silicon's image shares no file with x64's: it is booted too,
    // under vz, before either pointer moves.
    const arm = wf.jobs['boot-arm64']!
    expect(arm.needs).toEqual(['publish'])
    expect((arm as unknown as { 'runs-on': string })['runs-on']).toBe(
      'host-macos-arm64',
    )
    expect(text(arm)).not.toContain('secrets.')
    const armInstall = arm.steps.findIndex((s) =>
      s.run?.includes(
        'vm-release.ts install "${{ needs.publish.outputs.version }}"',
      ),
    )
    const armLive = arm.steps.findIndex(
      (s) =>
        s.run?.includes('src/isolation/guest-layers.e2e.test.ts') &&
        s.run.includes('src/task.e2e.test.ts'),
    )
    expect(armInstall).toBeGreaterThanOrEqual(0)
    expect(armLive).toBeGreaterThan(armInstall)
    expect(arm.steps[armLive]!.env).toEqual({
      TEST_VM_CONFIG_DIR: '${{ runner.temp }}/mirab',
    })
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
      '--manifest current/manifest.json --commit "$GITHUB_SHA"',
    )
    expect(latest.steps[check]!.run).toContain('manifest.json.sig.mldsa87')
  })

  test("each build keeps the files whose inputs are the published latest's, and publish uploads every new file under its sha256 before the version", () => {
    // A layer (or kernel, base, helper) is built and uploaded again only
    // when what it is built from changed: vm-release.ts decides against the
    // published latest, whose signature it checks.
    const previous =
      '--previous https://mirab-releases.addisresearch.com/mirab-guest'
    for (const job of ['images', 'vz']) {
      const build = wf.jobs[job]!.steps.filter((s) =>
        /vm-release\.ts (build|helper) /.test(s.run ?? ''),
      )
      expect(build).toHaveLength(1)
      expect(build[0]!.run).toContain(previous)
      // The build decides with no key in hand.
      expect(text(build[0])).not.toContain('secrets.')
    }
    const steps = wf.jobs.publish!.steps
    const layout = wf.jobs.manifest!.steps.find(
      (s) => s.name === 'Version, layout and manifest',
    )!
    for (const part of [
      'vm-x64',
      'vm-arm64',
      'vz-darwin-x64',
      'vz-darwin-arm64',
    ])
      expect(layout.run).toContain(`artifacts/${part}/build.json`)
    const upload = steps.find((s) => s.name === 'Upload the version')!.run!
    const blobs = upload.indexOf(
      'aws s3 sync guest/blobs/ "s3://${R2_BUCKET_RELEASES}/mirab-guest/blobs/"',
    )
    expect(blobs).toBeGreaterThanOrEqual(0)
    // A file is at its address before any manifest names it there.
    expect(blobs).toBeLessThan(upload.indexOf('aws s3 sync "guest/${V}/"'))
    expect(upload.slice(blobs)).toMatch(/--size-only[^\n]*immutable/)
    // Read back: every file the signed manifest names, new or kept.
    const read = steps.find((s) =>
      s.run?.includes('vm-release.ts verify served/'),
    )!.run!
    expect(read).toContain('vm-release.ts files served/manifest.json')
    expect(read).toContain('test -s served/files.txt')
    expect(read).toContain('mirab-guest/$file')
  })

  test('only main publishes; the daily rebuild follows only a successful daily check on main', () => {
    for (const job of ['manifest', 'sign', 'record', 'publish', 'latest'])
      expect(wf.jobs[job]!.if).toContain("github.ref == 'refs/heads/main'")
    expect(wf.on.workflow_run.branches).toEqual(['main'])
    expect(wf.jobs.resolve!.if).toContain(
      "github.event.workflow_run.conclusion == 'success'",
    )
    expect(wf.jobs.resolve!.if).toContain("github.ref == 'refs/heads/main'")
  })
})

describe('every job that holds a key runs only the Bun it checked', () => {
  for (const file of [
    'guest.yml',
    'release.yml',
    'promote.yml',
    'pq-sign.yml',
  ]) {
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
        // A job that runs no Bun at all (guest.yml's record) needs none.
        const runsBun = steps.some((s) =>
          /"\$BUN"|(^|[\s;&|(!])bun\s/m.test(s.run ?? ''),
        )
        if (!runsBun) continue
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
