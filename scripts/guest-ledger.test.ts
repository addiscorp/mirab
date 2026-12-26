// guest.yml's release ledger, run for real: the sign job's envelope step and
// the record job, taken from the workflow as GitHub runs them (bash), with
// curl, aws, plutil and sleep stood in for by small scripts over a folder
// that plays the bucket (mirab-releases). What they must do (docs/VM.md
// "Signing mirab-guest"):
// - the ledger is kept per LMS key: released/<key>/<version>/ and
//   signed-<key>.json, so a rotated key isn't blocked by the old one's;
// - the envelope carries every record this key released, says
//   none-published for a key with none, and stops when the ledger's pointer
//   is gone but latest has a record under this key (a lost ledger);
// - record writes released/ and the pointer, retries its uploads, and never
//   moves the pointer to a lower leaf.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT = join(import.meta.dir, '..')
type Step = { name?: string; run?: string }
const wf = Bun.YAML.parse(
  readFileSync(join(ROOT, '.github/workflows/guest.yml'), 'utf8'),
) as { jobs: Record<string, { if?: string; steps: Step[] }> }
const step = (job: string, name: string) =>
  wf.jobs[job]!.steps.find((s) => s.name === name)!.run!

const KEY = 'a'.repeat(64)
/** A mirab-guest version, the n-th. */
const ver = (n: number) => `v2026-12-03-${1796200000 + n}`
const OLD = 'b'.repeat(64)

let tmp: string
beforeAll(() => {
  mkdirSync(resolve('.tmp'), { recursive: true })
  tmp = mkdtempSync(resolve('.tmp/ledger-'))
})
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** A bucket folder and shims for curl, aws, plutil and sleep over it. */
function world() {
  const dir = mkdtempSync(join(tmp, 'w-'))
  const bucket = join(dir, 'bucket')
  const bin = join(dir, 'bin')
  mkdirSync(bucket, { recursive: true })
  mkdirSync(bin)
  const shim = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  // curl [-sS|-fsSL] [-o file] [-w fmt] <url>: the bucket, by path.
  shim(
    'curl',
    `out=""; fmt=""; fail=0; url=""
while [ $# -gt 0 ]; do case "$1" in
  -o) out="$2"; shift 2 ;; -w) fmt="$2"; shift 2 ;;
  -f*) fail=1; shift ;; -*) shift ;; *) url="$1"; shift ;; esac; done
path="\${url#https://mirab-releases.addisresearch.com/}"; path="\${path%%\\?*}"
f="${bucket}/$path"
if [ -f "$f" ]; then
  if [ -n "$out" ]; then cp "$f" "$out"; else cat "$f"; fi
  [ -n "$fmt" ] && printf 200; exit 0
fi
[ -n "$fmt" ] && printf 404
[ "$fail" = 1 ] && exit 22; exit 0`,
  )
  // aws s3 cp <from> <to> [...]: s3://mirab-releases/<path> is the bucket.
  // FAIL_PUTS=<n>: the first n uploads fail.
  shim(
    'aws',
    `[ "$1 $2" = "s3 cp" ] || { echo "aws shim: $*" >&2; exit 2; }
from="$3"; to="$4"
map() { echo "${bucket}/\${1#s3://mirab-releases/}"; }
case "$from" in s3://*)
  src="$(map "$from")"
  [ -f "$src" ] || { echo "An error occurred (404) when calling the HeadObject operation: Not Found" >&2; exit 1; }
  cp "$src" "$to"; exit 0 ;;
esac
n=$(cat "${dir}/puts" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/puts"
if [ "$n" -lt "\${FAIL_PUTS:-0}" ]; then echo "aws shim: upload failed" >&2; exit 1; fi
dst="$(map "$to")"; mkdir -p "$(dirname "$dst")"; cp "$from" "$dst"`,
  )
  // plutil -extract <keypath> raw -o - <file>: a JSON field, by a dotted
  // keypath as plutil takes it.
  shim(
    'plutil',
    `exec python3 -c 'import functools,json,sys; print(functools.reduce(lambda d, k: d[k], sys.argv[1].split("."), json.load(open(sys.argv[2]))))' "$2" "$6"`,
  )
  shim('sleep', 'exit 0')
  if (spawnSync('sh', ['-c', 'command -v sha256sum']).status !== 0)
    shim('sha256sum', 'exec shasum -a 256 "$@"')
  const put = (path: string, body: string | Buffer) => {
    const f = join(bucket, 'mirab-guest', path)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, body)
  }
  const get = (path: string) => {
    const f = join(bucket, 'mirab-guest', path)
    return existsSync(f) ? readFileSync(f, 'utf8') : undefined
  }
  /** A record of `version` signed by `key` at `leaf`. */
  const record = (key: string, version: string, leaf: number) => {
    put(`released/${key}/${version}/manifest.json`, `{"v":"${version}"}\n`)
    put(
      `released/${key}/${version}/manifest.json.sig.lms`,
      Buffer.from(`lms ${version} ${leaf}`).toString('base64') + '\n',
    )
    put(
      `released/${key}/${version}/manifest.json.sig.mldsa87`,
      Buffer.from(`ml ${version}`).toString('base64') + '\n',
    )
  }
  const pointer = (path: string, version: string, leaf?: number) =>
    put(
      path,
      JSON.stringify({
        name: 'mirab-guest',
        version,
        ...(leaf === undefined ? {} : { leaf }),
      }) + '\n',
    )
  const run = (script: string, env: Record<string, string>) => {
    const runnerTemp = join(dir, 'runner')
    mkdirSync(join(runnerTemp, 'sign'), { recursive: true })
    const r = spawnSync('bash', ['-e', '-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_RUN_ID: '7',
        GITHUB_OUTPUT: join(dir, 'output'),
        R2_BUCKET_RELEASES: 'mirab-releases',
        R2_ENDPOINT: 'https://r2.invalid',
        ...env,
      },
    })
    const envelopeFile = join(runnerTemp, 'sign', 'envelope')
    return {
      status: r.status,
      out: r.stdout + r.stderr,
      envelope: existsSync(envelopeFile)
        ? readFileSync(envelopeFile, 'utf8')
        : '',
    }
  }
  return { dir, put, get, record, pointer, run }
}

const manifestB64 = (version: string) =>
  Buffer.from(`{"v":"${version}"}\n`).toString('base64')

describe("the sign job's envelope: every leaf this key released", () => {
  const envelope = step(
    'sign',
    'The envelope for pq-sign (the manifest, and what is already released)',
  )
  const go = (w: ReturnType<typeof world>) => {
    writeFileSync(join(w.dir, 'runner-manifest'), '{"new":1}\n')
    mkdirSync(join(w.dir, 'runner', 'sign'), { recursive: true })
    writeFileSync(join(w.dir, 'runner', 'sign', 'manifest.json'), '{"new":1}\n')
    return w.run(envelope, { PROTOCOL: '4', LMS_KEY: KEY })
  }
  const published = (e: string) =>
    e
      .split('\n')
      .filter((l) => l.startsWith('published '))
      .map((l) => l.split(' ')[1])

  test('a key with no ledger: none-published (pq-sign refuses it once the key has signed)', () => {
    const w = world()
    const r = go(w)
    expect(r.status).toBe(0)
    expect(r.envelope.split('\n')[0]).toStartWith('manifest ')
    expect(r.envelope).toContain('\nnone-published\n')
  })

  test("the key's ledger and latest's record go in", () => {
    const w = world()
    w.record(KEY, ver(5), 5)
    w.record(KEY, ver(4), 4)
    w.pointer(`signed-${KEY}.json`, ver(5), 5)
    w.pointer('protocol-4/latest.json', ver(4))
    const r = go(w)
    expect(r.status).toBe(0)
    expect(published(r.envelope)).toEqual([
      manifestB64(ver(5)),
      manifestB64(ver(4)),
    ])
    expect(r.envelope).not.toContain('none-published')
  })

  test("a rotated key isn't blocked by the old key's ledger, or by latest from the old key", () => {
    const w = world()
    w.record(OLD, ver(9), 9)
    w.pointer(`signed-${OLD}.json`, ver(9), 9)
    w.pointer('protocol-4/latest.json', ver(9))
    const r = go(w)
    expect(r.status).toBe(0)
    expect(published(r.envelope)).toEqual([])
    expect(r.envelope).toContain('\nnone-published\n')
  })

  test("the ledger's pointer gone while latest has a record under this key: a lost ledger, stop", () => {
    const w = world()
    w.record(KEY, ver(4), 4)
    w.pointer('protocol-4/latest.json', ver(4))
    const r = go(w)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('the release ledger was lost')
  })

  test('a key that is not 64 hex stops before any request', () => {
    for (const key of [
      '',
      'A'.repeat(64),
      'a'.repeat(63),
      `${'a'.repeat(63)}/`,
      '../x',
    ]) {
      const w = world()
      writeFileSync(join(w.dir, 'puts'), '0')
      mkdirSync(join(w.dir, 'runner', 'sign'), { recursive: true })
      writeFileSync(join(w.dir, 'runner', 'sign', 'manifest.json'), '{}\n')
      const r = w.run(envelope, { PROTOCOL: '4', LMS_KEY: key })
      expect({ key, status: r.status }).toEqual({ key, status: 1 })
      expect(r.out).toContain('is not a sha256')
    }
  }, 60_000)

  test('a pointer naming something that is not a mirab-guest version stops', () => {
    for (const bad of [
      '../../x',
      'v1',
      'v2026-12-03-179620000',
      `${ver(1)}/..`,
      '',
    ]) {
      for (const pointer of [`signed-${KEY}.json`, 'protocol-4/latest.json']) {
        const w = world()
        w.pointer(pointer, bad, 1)
        const r = go(w)
        expect({ bad, pointer, status: r.status }).toEqual({
          bad,
          pointer,
          status: 1,
        })
        expect(r.out).toContain('not a mirab-guest version')
      }
    }
  }, 60_000)

  test('a pointer naming a version with no record stops', () => {
    const w = world()
    w.pointer(`signed-${KEY}.json`, ver(5), 5)
    const r = go(w)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('which has no record')
  })
})

describe('the record job', () => {
  const record = step('record', 'The record, written and read back')
  const env = (leaf: number, more: Record<string, string> = {}) => ({
    V: ver(leaf),
    MANIFEST: manifestB64(ver(leaf)),
    WANT: new Bun.CryptoHasher('sha256')
      .update(Buffer.from(manifestB64(ver(leaf)), 'base64'))
      .digest('hex'),
    SIG_LMS: Buffer.from(`lms ${leaf}`).toString('base64'),
    SIG_MLDSA87: Buffer.from(`ml ${leaf}`).toString('base64'),
    LEAF: String(leaf),
    LMS_KEY: KEY,
    ...more,
  })

  test('records under the key: released/<key>/<version>/ and signed-<key>.json', () => {
    const w = world()
    const r = w.run(record, env(3))
    expect(r.status).toBe(0)
    expect(w.get(`released/${KEY}/${ver(3)}/manifest.json`)).toBe(
      `{"v":"${ver(3)}"}\n`,
    )
    expect(w.get(`released/${KEY}/${ver(3)}/manifest.json.sig.lms`)).toBe(
      Buffer.from('lms 3').toString('base64') + '\n',
    )
    expect(JSON.parse(w.get(`signed-${KEY}.json`)!)).toEqual({
      name: 'mirab-guest',
      version: ver(3),
      leaf: 3,
    })
    expect(w.get('signed.json')).toBeUndefined()
  })

  test('an upload that fails is tried again', () => {
    const w = world()
    const r = w.run(record, env(3, { FAIL_PUTS: '2' }))
    expect({ status: r.status, out: r.out }).toMatchObject({ status: 0 })
    expect(r.out).toContain('try 1 of 3')
    expect(w.get(`released/${KEY}/${ver(3)}/manifest.json`)).toBeDefined()
  })

  test('the pointer never moves to a lower leaf; the lower record is still written', () => {
    const w = world()
    w.record(KEY, ver(6), 6)
    w.pointer(`signed-${KEY}.json`, ver(6), 6)
    const r = w.run(record, env(5))
    expect(r.status).toBe(0)
    expect(r.out).toContain('left where it is')
    expect(JSON.parse(w.get(`signed-${KEY}.json`)!).leaf).toBe(6)
    expect(w.get(`released/${KEY}/${ver(5)}/manifest.json`)).toBe(
      `{"v":"${ver(5)}"}\n`,
    )
    // A higher leaf moves it.
    expect(w.run(record, env(7)).status).toBe(0)
    expect(JSON.parse(w.get(`signed-${KEY}.json`)!).leaf).toBe(7)
  })

  test('it runs whenever the sign job produced a signature, not only when that job succeeded', () => {
    const cond = wf.jobs.record!.if!
    expect(cond).toContain('always()')
    expect(cond).toContain("needs.sign.outputs.leaf != ''")
    expect(cond).not.toContain('needs.sign.result')
  })
})

describe("the manifest job's LMS key", () => {
  const layout = step('manifest', 'Version, layout and manifest')
  // The lines that make the lms_key output, run with a stand-in Bun.
  const at = layout.indexOf('# The LMS key mirab holds')
  const snippet = layout.slice(at)

  const run = (bun: string) => {
    const dir = mkdtempSync(join(tmp, 'm-'))
    writeFileSync(join(dir, 'bun'), `#!/bin/bash\n${bun}\n`)
    chmodSync(join(dir, 'bun'), 0o755)
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${snippet}`], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        BUN: join(dir, 'bun'),
        GITHUB_OUTPUT: join(dir, 'output'),
      },
    })
    const out = existsSync(join(dir, 'output'))
      ? readFileSync(join(dir, 'output'), 'utf8')
      : ''
    return { status: r.status, out, log: r.stdout + r.stderr }
  }

  test('it is the snippet at the end of the step', () => {
    expect(at).toBeGreaterThan(0)
    expect(snippet).toContain('lms_key')
  })

  test('a key from Bun becomes the output', () => {
    const r = run(`echo ${KEY}`)
    expect(r.status).toBe(0)
    expect(r.out).toBe(`lms_key=${KEY}\n`)
  })

  test('Bun failing fails the step, and no output is written', () => {
    const r = run('echo "error: no keys" >&2; exit 1')
    expect(r.status).not.toBe(0)
    expect(r.out).toBe('')
  })

  test('anything but 64 hex fails the step', () => {
    for (const bad of ['', 'not a key', 'a'.repeat(63)]) {
      const r = run(`echo '${bad}'`)
      expect({ bad, status: r.status }).toEqual({ bad, status: 1 })
      expect(r.out).toBe('')
    }
  })
})

describe("the sign job's pin check: the installed pq-sign is tools/pq-sign/release.json's", () => {
  const pin = step('sign', 'The installed pq-sign is the pinned one')
  const pinned = JSON.parse(
    readFileSync(join(ROOT, 'tools/pq-sign/release.json'), 'utf8'),
  ) as { version: string; 'darwin-arm64': { url: string; sha256: string } }

  test('release.json pins a sha256 for the version Cargo.toml builds, at its immutable URL', () => {
    const cargo = readFileSync(join(ROOT, 'tools/pq-sign/Cargo.toml'), 'utf8')
    expect(cargo).toContain(`version = "${pinned.version}"`)
    expect(pinned['darwin-arm64'].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(pinned['darwin-arm64'].url).toBe(
      `https://mirab-releases.addisresearch.com/pq-sign/v${pinned.version}/pq-sign-darwin-arm64`,
    )
  })

  // The step as GitHub runs it, from a checkout of this repo, with
  // shasum standing in for the installed binary's bytes.
  const run = (installed: string) => {
    const w = world()
    mkdirSync(join(w.dir, 'tools/pq-sign'), { recursive: true })
    writeFileSync(
      join(w.dir, 'tools/pq-sign/release.json'),
      readFileSync(join(ROOT, 'tools/pq-sign/release.json')),
    )
    const shim = join(w.dir, 'bin', 'shasum')
    writeFileSync(
      shim,
      `#!/bin/bash\n[ "$3" = /usr/local/libexec/pq-sign ] || exit 9\necho "${installed}  $3"\n`,
    )
    chmodSync(shim, 0o755)
    return w.run(pin, {})
  }

  test('the pinned bytes pass', () => {
    expect(run(pinned['darwin-arm64'].sha256).status).toBe(0)
  })

  test('any other bytes are refused', () => {
    const r = run('0'.repeat(64))
    expect(r.status).toBe(1)
    expect(r.out).toContain('not the pinned')
  })
})
