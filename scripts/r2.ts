// Hands release files from job to job through R2, never GitHub artifacts:
// the private mirab-staging bucket, never mirab-releases. Bun's own S3
// client: the mirab image has no aws CLI, and Bun is on every runner of ours
// (the avacanada/ava scripts/r2.ts pattern).
//
//   bun scripts/r2.ts stage <dir> <prefix/>     every file in the folder, then
//                                               <prefix/>files.json: path, size, sha256
//   bun scripts/r2.ts fetch <prefix/> <dir>     every file files.json lists, each
//                                               checked against its size and sha256
//   bun scripts/r2.ts clean <prefix/>           every object under the prefix
//
// fetch refuses (exit 1) when files.json is missing, or a listed file is
// missing or its bytes differ from what stage recorded. Objects under the
// prefix that files.json doesn't list (a re-run's leftovers) are ignored.
//
// Credentials and place come from the environment the workflow sets, all
// STAGING_-prefixed so the publish job's own release keys (AWS_*, R2_*) are
// never picked up by mistake: STAGING_R2_ENDPOINT, STAGING_AWS_ACCESS_KEY_ID,
// STAGING_AWS_SECRET_ACCESS_KEY, STAGING_R2_BUCKET.
import { S3Client } from 'bun'
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

export const MANIFEST = 'files.json'

export interface StagedFile {
  path: string
  size: number
  sha256: string
}

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`${name} isn't set`)
  return v
}

export function client(): S3Client {
  return new S3Client({
    accessKeyId: env('STAGING_AWS_ACCESS_KEY_ID'),
    secretAccessKey: env('STAGING_AWS_SECRET_ACCESS_KEY'),
    endpoint: env('STAGING_R2_ENDPOINT'),
    bucket: env('STAGING_R2_BUCKET'),
    region: 'auto',
  })
}

function prefixOf(p: string): string {
  if (!p.endsWith('/') || p.startsWith('/') || p.split('/').includes('..')) {
    throw new Error(`${p}: a prefix is relative and ends with /`)
  }
  return p
}

/** Everything an S3 error says (Bun's own message alone can be just "an
 *  unexpected error has occurred"): its name, code, HTTP status and cause. */
export function explain(e: unknown): string {
  if (!(e instanceof Error)) return String(e)
  const o = e as Error & {
    code?: unknown
    status?: unknown
    statusCode?: unknown
    path?: unknown
    cause?: unknown
  }
  const parts = [`${o.name}: ${o.message}`]
  for (const k of ['code', 'status', 'statusCode', 'path'] as const)
    if (o[k] !== undefined && o[k] !== '') parts.push(`${k}=${String(o[k])}`)
  if (o.cause !== undefined) parts.push(`cause: ${explain(o.cause)}`)
  return parts.join('; ')
}

/** Waits before each retry; a test sets them to zero. */
export const RETRY_DELAYS_MS = [2_000, 8_000, 30_000]

/** A failure a retry can't fix (the bytes came down whole and are wrong). */
export class Final extends Error {}

/** How long one attempt may take: a floor, plus time for its bytes at a
 *  slow-but-healthy rate. Both runs that failed on 2 Dec stalled (43 and 5.5
 *  minutes) rather than erroring; a test lowers these. */
export const ATTEMPT = { minMs: 120_000, bytesPerSecond: 512 * 1024 }

function attemptMs(bytes: number): number {
  return ATTEMPT.minMs + Math.ceil((bytes / ATTEMPT.bytesPerSecond) * 1000)
}

/** `work`, or an error once `ms` have passed without it settling. */
export async function bounded<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${Math.round(ms / 1000)} s`)),
      ms,
    )
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** `work`, retried after each delay in `RETRY_DELAYS_MS` when it throws
 *  (except `Final`); every failure is logged with what it was, and the last
 *  one is thrown. */
export async function retried<T>(
  what: string,
  work: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work()
    } catch (e) {
      if (e instanceof Final) throw e
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined)
        throw new Error(
          `${what}: ${explain(e)} (after ${attempt + 1} attempts)`,
        )
      console.error(
        `${what}: attempt ${attempt + 1} failed (${explain(e)}); retrying in ${delay / 1000} s`,
      )
      await Bun.sleep(delay)
    }
  }
}

export async function sha256(file: string): Promise<string> {
  const h = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(file).stream()) h.update(chunk)
  return h.digest('hex')
}

/** Every key under `prefix`, following the listing's pages. */
async function keys(s3: S3Client, prefix: string): Promise<string[]> {
  const out: string[] = []
  let startAfter: string | undefined
  for (;;) {
    const page = await s3.list({ prefix, startAfter, maxKeys: 1000 })
    const found = (page.contents ?? []).map((c) => c.key)
    out.push(...found)
    if (!page.isTruncated || found.length === 0) return out
    startAfter = found[found.length - 1]
  }
}

/** Uploads every file under `dir`, then the manifest of what it uploaded. */
export async function stage(
  s3: S3Client,
  dir: string,
  prefix: string,
): Promise<StagedFile[]> {
  prefixOf(prefix)
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(dir, join(f.parentPath, f.name)).split(sep).join('/'))
    .sort()
  if (files.length === 0) throw new Error(`${dir} has no files to stage`)
  if (files.includes(MANIFEST))
    throw new Error(`${dir}/${MANIFEST} would clash with the manifest`)
  const staged: StagedFile[] = []
  for (const path of files) {
    const from = join(dir, path)
    const entry = {
      path,
      size: Bun.file(from).size,
      sha256: await sha256(from),
    }
    await retried(`staging ${prefix}${path}`, () =>
      bounded(
        attemptMs(entry.size),
        s3.write(prefix + path, Bun.file(from), {
          type: 'application/octet-stream',
        }),
      ),
    )
    staged.push(entry)
    console.log(
      `staged ${from} → ${prefix}${path} (${entry.size} bytes, sha256 ${entry.sha256})`,
    )
  }
  // Last, so a fetch never sees a manifest whose files aren't all there yet.
  await retried(`staging ${prefix}${MANIFEST}`, () =>
    bounded(
      attemptMs(0),
      s3.write(prefix + MANIFEST, JSON.stringify(staged, null, 2) + '\n', {
        type: 'application/json',
      }),
    ),
  )
  return staged
}

/** Downloads every file the manifest lists and checks each one's bytes. */
export async function fetchStaged(
  s3: S3Client,
  prefix: string,
  dir: string,
): Promise<StagedFile[]> {
  prefixOf(prefix)
  const manifest = s3.file(prefix + MANIFEST)
  const found = await retried(`checking ${prefix}${MANIFEST}`, () =>
    bounded(attemptMs(0), manifest.exists()),
  )
  if (!found)
    throw new Error(`${prefix}${MANIFEST} isn't there: nothing was staged`)
  const staged = (await retried(`reading ${prefix}${MANIFEST}`, () =>
    bounded(attemptMs(0), manifest.json()),
  )) as StagedFile[]
  if (!Array.isArray(staged) || staged.length === 0)
    throw new Error(`${prefix}${MANIFEST} lists no files`)
  for (const f of staged) {
    if (f.path.startsWith('/') || f.path.split('/').includes('..'))
      throw new Error(`${f.path}: not a path under ${dir}`)
    const to = join(dir, f.path)
    mkdirSync(dirname(to), { recursive: true })
    const object = s3.file(prefix + f.path)
    if (
      !(await retried(`checking ${prefix}${f.path}`, () =>
        bounded(attemptMs(0), object.exists()),
      ))
    )
      throw new Error(
        `${prefix}${f.path} is listed in ${MANIFEST} but isn't there`,
      )
    // An object that isn't the size stage recorded is a bad stage, not bad
    // luck: no retry. Otherwise a download cut short, or a transient error
    // mid-stream, is retried, and each attempt's bytes are checked; bytes that
    // come down whole (the right size) with the wrong sha256 aren't retried.
    const stored = (
      await retried(`checking ${prefix}${f.path}`, () =>
        bounded(attemptMs(0), object.stat()),
      )
    ).size
    if (stored !== f.size)
      throw new Error(
        `${prefix}${f.path} doesn't match what was staged: it is ${stored} bytes in the bucket; expected ${f.size} bytes, sha256 ${f.sha256}`,
      )
    // Into `<file>.part`, renamed only once its bytes match: a failed or cut
    // attempt never leaves wrong bytes under the real name.
    const part = `${to}.part`
    let got: string
    try {
      got = await retried(`fetching ${prefix}${f.path}`, async () => {
        rmSync(part, { force: true })
        await bounded(attemptMs(f.size), Bun.write(part, object))
        const size = Bun.file(part).size
        const sum = await sha256(part)
        if (size !== f.size || sum !== f.sha256) {
          throw new (size === f.size ? Final : Error)(
            `${prefix}${f.path} doesn't match what was staged: ${size} bytes, sha256 ${sum}; expected ${f.size} bytes, sha256 ${f.sha256}`,
          )
        }
        return sum
      })
    } catch (e) {
      rmSync(part, { force: true })
      throw e
    }
    renameSync(part, to)
    console.log(`fetched ${prefix}${f.path} → ${to} (sha256 ${got}, matches)`)
  }
  return staged
}

/** Deletes every object under `prefix`. */
export async function clean(s3: S3Client, prefix: string): Promise<number> {
  prefixOf(prefix)
  const all = await retried(`listing ${prefix}`, () =>
    bounded(attemptMs(0), keys(s3, prefix)),
  )
  for (const k of all)
    await retried(`removing ${k}`, () => bounded(attemptMs(0), s3.delete(k)))
  console.log(`removed ${all.length} object(s) under ${prefix}`)
  return all.length
}

/** The command line: runs one command and exits, 0 once it succeeded, 1 with
 *  the error explained. The exit is not left to the event loop: a stalled
 *  attempt that `bounded` gave up on is not aborted and may still hold a
 *  socket open, which would keep the step running after the command
 *  succeeded. */
export async function cli(args: string[]): Promise<never> {
  const [cmd, a, b] = args
  try {
    if (cmd === 'stage' && a && b) await stage(client(), a, b)
    else if (cmd === 'fetch' && a && b) await fetchStaged(client(), a, b)
    else if (cmd === 'clean' && a) await clean(client(), a)
    else
      throw new Error(
        'usage: r2.ts stage <dir> <prefix/> | fetch <prefix/> <dir> | clean <prefix/>',
      )
  } catch (e) {
    console.error(`r2.ts: ${explain(e)}`)
    process.exit(1)
  }
  process.exit(0)
}

if (import.meta.main) await cli(process.argv.slice(2))
