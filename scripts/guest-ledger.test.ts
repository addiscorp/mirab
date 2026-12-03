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
path="\${url#https://mirab-releases.addis.gg/}"; path="\${path%%\\?*}"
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
  // plutil -extract <key> raw -o - <file>: a top-level JSON field.
  shim(
    'plutil',
    `exec python3 -c 'import json,sys; print(json.load(open(sys.argv[2]))[sys.argv[1]])' "$2" "$6"`,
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
    w.record(KEY, 'v5', 5)
    w.record(KEY, 'v4', 4)
    w.pointer(`signed-${KEY}.json`, 'v5', 5)
    w.pointer('protocol-4/latest.json', 'v4')
    const r = go(w)
    expect(r.status).toBe(0)
    expect(published(r.envelope)).toEqual([
      manifestB64('v5'),
      manifestB64('v4'),
    ])
    expect(r.envelope).not.toContain('none-published')
  })

  test("a rotated key isn't blocked by the old key's ledger, or by latest from the old key", () => {
    const w = world()
    w.record(OLD, 'v9', 9)
    w.pointer(`signed-${OLD}.json`, 'v9', 9)
    w.pointer('protocol-4/latest.json', 'v9')
    const r = go(w)
    expect(r.status).toBe(0)
    expect(published(r.envelope)).toEqual([])
    expect(r.envelope).toContain('\nnone-published\n')
  })

  test("the ledger's pointer gone while latest has a record under this key: a lost ledger, stop", () => {
    const w = world()
    w.record(KEY, 'v4', 4)
    w.pointer('protocol-4/latest.json', 'v4')
    const r = go(w)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('the release ledger was lost')
  })

  test('a pointer naming a version with no record stops', () => {
    const w = world()
    w.pointer(`signed-${KEY}.json`, 'v5', 5)
    const r = go(w)
    expect(r.status).not.toBe(0)
    expect(r.out).toContain('which has no record')
  })
})

describe('the record job', () => {
  const record = step('record', 'The record, written and read back')
  const env = (leaf: number, more: Record<string, string> = {}) => ({
    V: `v${leaf}`,
    MANIFEST: manifestB64(`v${leaf}`),
    WANT: new Bun.CryptoHasher('sha256')
      .update(Buffer.from(manifestB64(`v${leaf}`), 'base64'))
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
    expect(w.get(`released/${KEY}/v3/manifest.json`)).toBe('{"v":"v3"}\n')
    expect(w.get(`released/${KEY}/v3/manifest.json.sig.lms`)).toBe(
      Buffer.from('lms 3').toString('base64') + '\n',
    )
    expect(JSON.parse(w.get(`signed-${KEY}.json`)!)).toEqual({
      name: 'mirab-guest',
      version: 'v3',
      leaf: 3,
    })
    expect(w.get('signed.json')).toBeUndefined()
  })

  test('an upload that fails is tried again', () => {
    const w = world()
    const r = w.run(record, env(3, { FAIL_PUTS: '2' }))
    expect({ status: r.status, out: r.out }).toMatchObject({ status: 0 })
    expect(r.out).toContain('try 1 of 3')
    expect(w.get(`released/${KEY}/v3/manifest.json`)).toBeDefined()
  })

  test('the pointer never moves to a lower leaf; the lower record is still written', () => {
    const w = world()
    w.record(KEY, 'v6', 6)
    w.pointer(`signed-${KEY}.json`, 'v6', 6)
    const r = w.run(record, env(5))
    expect(r.status).toBe(0)
    expect(r.out).toContain('left where it is')
    expect(JSON.parse(w.get(`signed-${KEY}.json`)!).leaf).toBe(6)
    expect(w.get(`released/${KEY}/v5/manifest.json`)).toBe('{"v":"v5"}\n')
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
