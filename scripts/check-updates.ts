// Detect-and-propose upstream update checker for mirab's guest image
// (guest-agent/components.json, APS 29 §4 & §6).
//
// Read phase (no write token):
//   bun scripts/check-updates.ts --lane hourly|daily [--inventory <path>]
//                                [--cache <path>] [--write-proposal <path>]
//                                [--check-pr-state <path>] [--save-cache-if-noop] [--json]
//
// Relock phase (relock job, no write token, the proposal's Bun):
//   bun scripts/check-updates.ts --prepare-locks <plan.json> --out <path>
//   (the plan's target Bun runs only in a container: containerRelock)
//
// Write phase (propose job, GitHub App token, the Bun pinned on main):
//   bun scripts/check-updates.ts --apply-proposal <path> [--locks <path>]
//                                [--plan <path>] [--inventory <path>] [--cache <path>]
//                                [--updater-bot <login>] [--json]
//
// Combined local mode:
//   bun scripts/check-updates.ts --lane hourly|daily [--cache <path>] [--write | --open-pr] [--json]
//
// Reads each component's upstream source with conditional requests
// (ETag / If-Modified-Since), at most one check request per source per run,
// identifying itself as `mirab-updater (+https://github.com/addiscorp/mirab)`.
// Never publishes or merges; at most opens or updates ONE PR per lane.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  DEFAULT_INVENTORY_PATH,
  guestComponentsSchema,
  loadGuestComponents,
  checkToolLock,
  lockedPackages,
  NPM_REGISTRIES,
  toolPackageJson,
  toolSpecs,
  PEP440_FINAL_RE,
  PLAIN_SEMVER_RE,
  sha256MapSchema,
  updateLaneSchema,
  type GuestComponent,
  type GuestComponents,
  type UpdateLane,
} from './guest-components'

export const USER_AGENT = 'mirab-updater (+https://github.com/addiscorp/mirab)'
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000

export const httpCacheEntrySchema = z.object({
  etag: z.string().optional(),
  lastModified: z.string().optional(),
})
export type HttpCacheEntry = z.infer<typeof httpCacheEntrySchema>

export const httpCacheSchema = z.record(z.string(), httpCacheEntrySchema)
export type HttpCache = z.infer<typeof httpCacheSchema>

export const componentUpdateSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().min(1),
  fromVersion: z
    .string()
    .regex(PEP440_FINAL_RE, 'expected plain release version'),
  toVersion: z
    .string()
    .regex(PEP440_FINAL_RE, 'expected plain release version'),
  /** Optional human-readable labels (used for digest-only updates like base-os). */
  fromLabel: z.string().optional(),
  toLabel: z.string().optional(),
  sha256: sha256MapSchema.optional(),
  /** `lockfile`: an agent CLI installed from its bun.lock; the write phase
   *  regenerates that lockfile, and the registry's integrity is its digest. */
  digestSource: z.enum(['upstream', 'downloaded', 'lockfile']),
  digestNotes: z.array(z.string()),
  /** Upstream check URL whose conditional-request validator corresponds to this update. */
  cacheUrl: z.string().url().optional(),
})
export type ComponentUpdate = z.infer<typeof componentUpdateSchema>

export const componentErrorSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['upstream-error', 'digest-mismatch']),
  reason: z.string().min(1),
})
export type ComponentError = z.infer<typeof componentErrorSchema>

export const checkSummarySchema = z.object({
  lane: updateLaneSchema,
  checked: z.array(z.string()),
  upToDate: z.array(z.string()),
  skippedLocal: z.array(z.string()),
  updates: z.array(componentUpdateSchema),
  errors: z.array(componentErrorSchema),
  /** Safe validators for unchanged components (already up to date). */
  cache: httpCacheSchema,
  /** Validators for updated components; merged into `cache` only after PR push succeeds. */
  pendingCache: httpCacheSchema,
})
export type CheckSummary = z.infer<typeof checkSummarySchema>

export function parseCheckSummary(raw: unknown): CheckSummary {
  return checkSummarySchema.parse(raw)
}

export class UpstreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamError'
  }
}

export class DigestMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DigestMismatchError'
  }
}

export interface CheckOptions {
  lane: UpdateLane
  inventory: GuestComponents
  cache?: HttpCache
  githubToken?: string
  fetchImpl?: typeof fetch
  verifyDownloads?: boolean
  timeoutMs?: number
}

const HEX64 = /^[0-9a-f]{64}$/i
const NUMERIC_VERSION_RE = /^\d+(?:\.\d+)+$/

/** Validate and parse a plain release version (rejects pre-releases and non-versions). */
export function parseReleaseVersion(
  raw: string,
  style: 'semver' | 'pep440' = 'semver',
): number[] {
  const trimmed = raw.trim()
  const pattern = style === 'pep440' ? PEP440_FINAL_RE : PLAIN_SEMVER_RE
  if (!pattern.test(trimmed)) {
    throw new UpstreamError(
      `rejecting non-release version '${raw}' (expected ${style === 'pep440' ? 'plain numeric PEP 440 final release' : 'plain X.Y.Z release'})`,
    )
  }
  return trimmed.split('.').map((part) => Number(part))
}

/** Compare two plain numeric release versions strictly numerically. */
export function compareVersions(a: string, b: string): number {
  if (!NUMERIC_VERSION_RE.test(a) || !NUMERIC_VERSION_RE.test(b)) {
    throw new UpstreamError(
      `cannot compare non-release versions '${a}' and '${b}'`,
    )
  }
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va !== vb) return va < vb ? -1 : 1
  }
  return 0
}

/** Parse standard sha256sum / SHASUMS256.txt / sha256sums.asc lines. */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (!m) continue
    const digest = m[1]!.toLowerCase()
    const name = m[2]!.trim().replace(/^\.\//, '')
    map.set(name, digest)
  }
  return map
}

export function isGitHubApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'api.github.com'
  } catch {
    return false
  }
}

interface ConditionalResponse {
  notModified: boolean
  response?: Response
  validator?: HttpCacheEntry
}

interface SingleCheckResult {
  update: ComponentUpdate | null
  validator?: { url: string; entry: HttpCacheEntry }
}

function formatFetchError(
  url: string,
  err: unknown,
  timeoutMs: number,
): string {
  const e = err as { name?: string; message?: string }
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    return `request to ${url} timed out after ${timeoutMs}ms`
  }
  return `request to ${url} failed: ${e?.message ?? String(err)}`
}

async function conditionalGet(
  url: string,
  cache: HttpCache,
  seenCheckUrls: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  extraHeaders: Record<string, string> = {},
): Promise<ConditionalResponse> {
  if (seenCheckUrls.has(url)) {
    throw new UpstreamError(
      `refusing duplicate check request to ${url} in the same run`,
    )
  }
  seenCheckUrls.add(url)

  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    ...extraHeaders,
  }
  const cached = cache[url]
  if (cached?.etag) headers['If-None-Match'] = cached.etag
  if (cached?.lastModified) headers['If-Modified-Since'] = cached.lastModified

  let res: Response
  try {
    res = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new UpstreamError(formatFetchError(url, e, timeoutMs))
  }
  if (res.status === 304) return { notModified: true }
  if (!res.ok) {
    throw new UpstreamError(`GET ${url} returned HTTP ${res.status}`)
  }
  const etag = res.headers.get('etag') ?? undefined
  const lastModified = res.headers.get('last-modified') ?? undefined
  const validator =
    etag || lastModified
      ? {
          ...(etag ? { etag } : {}),
          ...(lastModified ? { lastModified } : {}),
        }
      : undefined
  return { notModified: false, response: res, validator }
}

async function plainGet(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      headers: {
        'User-Agent': USER_AGENT,
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    throw new UpstreamError(formatFetchError(url, e, timeoutMs))
  }
  if (!res.ok) {
    throw new UpstreamError(`GET ${url} returned HTTP ${res.status}`)
  }
  return res
}

async function downloadAndHash(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  extraHeaders: Record<string, string> = {},
): Promise<{ sha256: string; sha512Base64: string; sha1: string }> {
  const res = await plainGet(url, fetchImpl, timeoutMs, extraHeaders)
  const h256 = new Bun.CryptoHasher('sha256')
  const h512 = new Bun.CryptoHasher('sha512')
  const h1 = new Bun.CryptoHasher('sha1')
  const bytes = new Uint8Array(await res.arrayBuffer())
  h256.update(bytes)
  h512.update(bytes)
  h1.update(bytes)
  return {
    sha256: h256.digest('hex'),
    sha512Base64: h512.digest('base64'),
    sha1: h1.digest('hex'),
  }
}

interface GitHubAsset {
  name: string
  browser_download_url: string
  digest?: string | null
}
interface GitHubRelease {
  tag_name?: string
  prerelease?: boolean
  draft?: boolean
  assets?: GitHubAsset[]
}

async function checkGitHubRelease(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  githubToken?: string,
  verifyDownloads?: boolean,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'github-release') return { update: null }
  const url = `https://api.github.com/repos/${c.upstream.repo}/releases/latest`
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (githubToken && isGitHubApiUrl(url)) {
    headers.Authorization = `Bearer ${githubToken}`
  }

  const cond = await conditionalGet(
    url,
    cache,
    seen,
    fetchImpl,
    timeoutMs,
    headers,
  )
  const validator = cond.validator ? { url, entry: cond.validator } : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const release = (await cond.response.json()) as GitHubRelease
  if (!release.tag_name) {
    throw new UpstreamError(`GitHub release at ${url} is missing tag_name`)
  }
  if (release.draft || release.prerelease) {
    throw new UpstreamError(
      `GitHub release ${release.tag_name} of ${c.upstream.repo} is marked draft/prerelease`,
    )
  }

  const prefix = c.upstream.tagPrefix
  let latest: string
  if (prefix) {
    if (!release.tag_name.startsWith(prefix)) {
      throw new UpstreamError(
        `GitHub tag '${release.tag_name}' of ${c.upstream.repo} does not start with required prefix '${prefix}'`,
      )
    }
    latest = release.tag_name.slice(prefix.length)
  } else if (/^v\d+\.\d+\.\d+$/.test(release.tag_name)) {
    latest = release.tag_name.slice(1)
  } else {
    latest = release.tag_name
  }
  parseReleaseVersion(latest, 'semver')

  if (compareVersions(latest, c.version) <= 0) {
    return { update: null, validator }
  }

  const assets = release.assets ?? []
  const upstream = c.upstream
  let sumFileMap: Map<string, string> | undefined
  if (upstream.checksumAsset) {
    const sumAsset = assets.find((a) => a.name === upstream.checksumAsset)
    if (!sumAsset) {
      throw new UpstreamError(
        `release ${release.tag_name} of ${upstream.repo} is missing required checksum asset ${upstream.checksumAsset}`,
      )
    }
    const sumRes = await plainGet(
      sumAsset.browser_download_url,
      fetchImpl,
      timeoutMs,
    )
    sumFileMap = parseSha256Sums(await sumRes.text())
  }

  const nextSha: Record<string, string> = {}
  const notes: string[] = []
  let digestSource: 'upstream' | 'downloaded' = 'upstream'

  for (const [arch, template] of Object.entries(c.upstream.assets)) {
    const assetName = template.replaceAll('{version}', latest)
    const asset = assets.find((a) => a.name === assetName)
    if (!asset) {
      throw new UpstreamError(
        `release ${release.tag_name} of ${c.upstream.repo} is missing asset ${assetName}`,
      )
    }

    let apiDigest: string | undefined
    if (asset.digest) {
      const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest.trim())
      if (!m) {
        throw new DigestMismatchError(
          `${c.id} (${assetName}): invalid GitHub digest format '${asset.digest}'`,
        )
      }
      apiDigest = m[1]!.toLowerCase()
    }

    const fileDigest = sumFileMap?.get(assetName)
    if (upstream.checksumAsset && !fileDigest) {
      throw new UpstreamError(
        `${upstream.checksumAsset} in ${release.tag_name} of ${upstream.repo} is missing checksum for ${assetName}`,
      )
    }
    if (apiDigest && fileDigest && apiDigest !== fileDigest) {
      throw new DigestMismatchError(
        `${c.id} (${assetName}): GitHub asset digest ${apiDigest} disagrees with ${c.upstream.checksumAsset} ${fileDigest}`,
      )
    }

    const published = apiDigest ?? fileDigest
    if (published) {
      if (verifyDownloads) {
        const hashed = await downloadAndHash(
          asset.browser_download_url,
          fetchImpl,
          timeoutMs,
        )
        if (hashed.sha256 !== published) {
          throw new DigestMismatchError(
            `${c.id} (${assetName}): downloaded sha256 ${hashed.sha256} does not match published ${published}`,
          )
        }
      }
      nextSha[arch] = published
    } else {
      const hashed = await downloadAndHash(
        asset.browser_download_url,
        fetchImpl,
        timeoutMs,
      )
      nextSha[arch] = hashed.sha256
      digestSource = 'downloaded'
      notes.push(
        `${arch}: downloaded ${assetName} and hashed locally (upstream published no digest)`,
      )
    }
  }

  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: latest,
      sha256: nextSha,
      digestSource,
      digestNotes: notes,
    },
    validator,
  }
}

async function checkNodeDist(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'nodejs-dist') return { update: null }
  const cond = await conditionalGet(
    c.upstream.url,
    cache,
    seen,
    fetchImpl,
    timeoutMs,
  )
  const validator = cond.validator
    ? { url: c.upstream.url, entry: cond.validator }
    : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const releases = (await cond.response.json()) as { version?: string }[]
  if (!Array.isArray(releases)) {
    throw new UpstreamError(`expected array from ${c.upstream.url}`)
  }
  const majorRe = new RegExp(`^v(${c.upstream.major}\\.\\d+\\.\\d+)$`)
  let latest: string | undefined
  for (const r of releases) {
    const m = r.version ? majorRe.exec(r.version) : null
    if (!m) continue
    const v = m[1]!
    if (!latest || compareVersions(v, latest) > 0) latest = v
  }
  if (!latest || compareVersions(latest, c.version) <= 0) {
    return { update: null, validator }
  }

  const sumUrl = c.upstream.checksumUrlTemplate.replaceAll('{version}', latest)
  const sums = parseSha256Sums(
    await (await plainGet(sumUrl, fetchImpl, timeoutMs)).text(),
  )
  const nextSha: Record<string, string> = {}
  for (const [arch, template] of Object.entries(c.upstream.assets)) {
    const assetName = template.replaceAll('{version}', latest)
    const digest = sums.get(assetName)
    if (!digest) {
      throw new UpstreamError(`${sumUrl} is missing checksum for ${assetName}`)
    }
    nextSha[arch] = digest
  }
  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: latest,
      sha256: nextSha,
      digestSource: 'upstream',
      digestNotes: [],
    },
    validator,
  }
}

async function checkKernelOrg(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'kernel-org') return { update: null }
  const cond = await conditionalGet(
    c.upstream.url,
    cache,
    seen,
    fetchImpl,
    timeoutMs,
  )
  const validator = cond.validator
    ? { url: c.upstream.url, entry: cond.validator }
    : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const data = (await cond.response.json()) as {
    releases?: { version?: string }[]
  }
  if (!Array.isArray(data.releases)) {
    throw new UpstreamError(`expected releases array from ${c.upstream.url}`)
  }
  const seriesEscaped = c.upstream.series.replace('.', '\\.')
  const seriesRe = new RegExp(`^${seriesEscaped}\\.\\d+$`)
  let latest: string | undefined
  for (const r of data.releases) {
    if (!r.version || !seriesRe.test(r.version)) continue
    if (!latest || compareVersions(r.version, latest) > 0) latest = r.version
  }
  if (!latest || compareVersions(latest, c.version) <= 0) {
    return { update: null, validator }
  }

  const sums = parseSha256Sums(
    await (await plainGet(c.upstream.checksumUrl, fetchImpl, timeoutMs)).text(),
  )
  const assetName = c.upstream.assetTemplate.replaceAll('{version}', latest)
  const digest = sums.get(assetName)
  if (!digest) {
    throw new UpstreamError(
      `${c.upstream.checksumUrl} is missing checksum for ${assetName}`,
    )
  }
  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: latest,
      sha256: { source: digest },
      digestSource: 'upstream',
      digestNotes: [],
    },
    validator,
  }
}

async function checkNpm(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'npm') return { update: null }
  const base = (c.upstream.registryUrl ?? 'https://registry.npmjs.org').replace(
    /\/$/,
    '',
  )
  const tag = c.upstream.distTag ?? 'latest'
  const url = `${base}/${encodeURIComponent(c.upstream.package)}/${tag}`
  const cond = await conditionalGet(url, cache, seen, fetchImpl, timeoutMs)
  const validator = cond.validator ? { url, entry: cond.validator } : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const pkg = (await cond.response.json()) as {
    version?: string
    dist?: { tarball?: string; integrity?: string; shasum?: string }
  }
  if (!pkg.version) {
    throw new UpstreamError(`npm response at ${url} is missing version`)
  }
  parseReleaseVersion(pkg.version, 'semver')
  if (compareVersions(pkg.version, c.version) <= 0) {
    return { update: null, validator }
  }
  // An agent CLI installed from its lockfile: the update is the version.
  // The write phase bumps guest-agent/tools/<id>/package.json and regenerates
  // bun.lock against the registry (relockTools), which pins every package it
  // pulls in, per platform, by the registry's sha512.
  if (c.install) {
    return {
      update: {
        id: c.id,
        name: c.name,
        fromVersion: c.version,
        toVersion: pkg.version,
        digestSource: 'lockfile',
        digestNotes: [],
      },
      validator,
    }
  }
  if (!pkg.dist?.tarball) {
    throw new UpstreamError(
      `npm ${c.upstream.package}@${pkg.version} is missing dist.tarball`,
    )
  }

  const hashed = await downloadAndHash(pkg.dist.tarball, fetchImpl, timeoutMs)
  if (pkg.dist.integrity) {
    const [algo, expected] = pkg.dist.integrity.split('-', 2)
    if (algo === 'sha512' && expected !== hashed.sha512Base64) {
      throw new DigestMismatchError(
        `${c.id}@${pkg.version}: tarball sha512 does not match npm dist.integrity`,
      )
    }
    if (
      algo === 'sha256' &&
      Buffer.from(hashed.sha256, 'hex').toString('base64') !== expected
    ) {
      throw new DigestMismatchError(
        `${c.id}@${pkg.version}: tarball sha256 does not match npm dist.integrity`,
      )
    }
  }
  if (pkg.dist.shasum && pkg.dist.shasum.toLowerCase() !== hashed.sha1) {
    throw new DigestMismatchError(
      `${c.id}@${pkg.version}: tarball sha1 ${hashed.sha1} does not match npm dist.shasum ${pkg.dist.shasum}`,
    )
  }

  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: pkg.version,
      sha256: { tarball: hashed.sha256 },
      digestSource: 'downloaded',
      digestNotes: [
        `tarball: downloaded from npm and computed sha256 locally${pkg.dist.integrity || pkg.dist.shasum ? ' (verified against npm dist integrity/shasum)' : ' (upstream published no digest)'}`,
      ],
    },
    validator,
  }
}

async function checkPypi(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  verifyDownloads?: boolean,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'pypi') return { update: null }
  const base = (c.upstream.baseUrl ?? 'https://pypi.org').replace(/\/$/, '')
  const url = `${base}/pypi/${encodeURIComponent(c.upstream.package)}/json`
  const cond = await conditionalGet(url, cache, seen, fetchImpl, timeoutMs)
  const validator = cond.validator ? { url, entry: cond.validator } : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const data = (await cond.response.json()) as {
    info?: { version?: string }
    urls?: {
      filename?: string
      packagetype?: string
      url?: string
      digests?: { sha256?: string }
    }[]
  }
  const latest = data.info?.version
  if (!latest) {
    throw new UpstreamError(`PyPI response at ${url} is missing info.version`)
  }
  parseReleaseVersion(latest, 'pep440')
  if (compareVersions(latest, c.version) <= 0) {
    return { update: null, validator }
  }

  const wantType = c.upstream.packagetype ?? 'sdist'
  const file =
    data.urls?.find((u) => u.packagetype === wantType) ?? data.urls?.[0]
  if (!file) {
    throw new UpstreamError(
      `PyPI ${c.upstream.package} ${latest} has no release files`,
    )
  }

  let digest: string
  let digestSource: 'upstream' | 'downloaded' = 'upstream'
  const notes: string[] = []

  if (file.digests?.sha256) {
    if (!HEX64.test(file.digests.sha256)) {
      throw new DigestMismatchError(
        `${c.id} (${file.filename}): malformed PyPI sha256 '${file.digests.sha256}'`,
      )
    }
    digest = file.digests.sha256.toLowerCase()
    if (verifyDownloads && file.url) {
      const hashed = await downloadAndHash(file.url, fetchImpl, timeoutMs)
      if (hashed.sha256 !== digest) {
        throw new DigestMismatchError(
          `${c.id} (${file.filename}): downloaded sha256 ${hashed.sha256} does not match PyPI digest ${digest}`,
        )
      }
    }
  } else if (file.url) {
    const hashed = await downloadAndHash(file.url, fetchImpl, timeoutMs)
    digest = hashed.sha256
    digestSource = 'downloaded'
    notes.push(
      `downloaded ${file.filename ?? file.url} and hashed locally (upstream published no digest)`,
    )
  } else {
    throw new UpstreamError(
      `PyPI ${c.upstream.package} ${latest} has neither digest nor download URL`,
    )
  }

  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: latest,
      sha256: { source: digest },
      digestSource,
      digestNotes: notes,
    },
    validator,
  }
}

function parseSha256Prefixed(raw: string | null | undefined): string | null {
  if (!raw) return null
  const m = /^sha256:([0-9a-f]{64})$/i.exec(raw.trim())
  return m ? m[1]!.toLowerCase() : null
}

async function checkOciImage(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<SingleCheckResult> {
  if (c.upstream.type !== 'oci-image') return { update: null }
  const extraHeaders: Record<string, string> = {
    Accept:
      'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
  }
  if (c.upstream.tokenUrl) {
    const tokRes = await plainGet(c.upstream.tokenUrl, fetchImpl, timeoutMs)
    const tokBody = (await tokRes.json()) as {
      token?: string
      access_token?: string
    }
    const token = tokBody.token ?? tokBody.access_token
    if (!token) {
      throw new UpstreamError(
        `OCI token endpoint ${c.upstream.tokenUrl} returned no token`,
      )
    }
    extraHeaders.Authorization = `Bearer ${token}`
  }

  const registry = c.upstream.registry.replace(/\/$/, '')
  const manifestUrl = `${registry}/v2/${c.upstream.repository}/manifests/${encodeURIComponent(c.upstream.tag)}`
  const cond = await conditionalGet(
    manifestUrl,
    cache,
    seen,
    fetchImpl,
    timeoutMs,
    extraHeaders,
  )
  const validator = cond.validator
    ? { url: manifestUrl, entry: cond.validator }
    : undefined
  if (cond.notModified || !cond.response) return { update: null }

  const rawBytes = new Uint8Array(await cond.response.arrayBuffer())
  const computedIndex = new Bun.CryptoHasher('sha256')
    .update(rawBytes)
    .digest('hex')
  const headerDigest = cond.response.headers.get('docker-content-digest')
  if (headerDigest) {
    const parsedHeader = parseSha256Prefixed(headerDigest)
    if (!parsedHeader || parsedHeader !== computedIndex) {
      throw new DigestMismatchError(
        `${c.id}: Docker-Content-Digest '${headerDigest}' disagrees with manifest sha256:${computedIndex}`,
      )
    }
  }

  let doc: {
    manifests?: {
      digest?: string
      platform?: { os?: string; architecture?: string; variant?: string }
    }[]
  }
  try {
    doc = JSON.parse(new TextDecoder().decode(rawBytes))
  } catch (e) {
    throw new UpstreamError(
      `OCI manifest at ${manifestUrl} is not valid JSON: ${(e as Error).message}`,
    )
  }
  const manifests = doc.manifests ?? []
  const x64Entry = manifests.find(
    (m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64',
  )
  const arm64Entry = manifests.find(
    (m) => m.platform?.os === 'linux' && m.platform?.architecture === 'arm64',
  )
  const x64Digest = parseSha256Prefixed(x64Entry?.digest)
  const arm64Digest = parseSha256Prefixed(arm64Entry?.digest)
  if (!x64Digest || !arm64Digest) {
    throw new UpstreamError(
      `OCI index at ${manifestUrl} is missing linux/amd64 or linux/arm64 digest`,
    )
  }

  const nextSha = {
    index: computedIndex,
    x64: x64Digest,
    arm64: arm64Digest,
  }
  const prev = c.sha256
  const changed =
    !prev ||
    prev.index !== nextSha.index ||
    prev.x64 !== nextSha.x64 ||
    prev.arm64 !== nextSha.arm64
  if (!changed) return { update: null, validator }

  const prevShort = prev?.index ? prev.index.slice(0, 12) : 'unpinned'
  const nextShort = nextSha.index.slice(0, 12)
  return {
    update: {
      id: c.id,
      name: c.name,
      fromVersion: c.version,
      toVersion: c.version,
      fromLabel: `${c.version} (sha256:${prevShort})`,
      toLabel: `${c.version} (sha256:${nextShort})`,
      sha256: nextSha,
      digestSource: 'upstream',
      digestNotes: [],
    },
    validator,
  }
}

/** Check components for `options.lane` (`daily` covers every component, hourly ones included). */
export async function checkUpdates(
  options: CheckOptions,
): Promise<CheckSummary> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const inputCache: HttpCache = structuredClone(options.cache ?? {})
  const safeCache: HttpCache = structuredClone(inputCache)
  const pendingCache: HttpCache = {}
  const seenCheckUrls = new Set<string>()
  const checked: string[] = []
  const upToDate: string[] = []
  const skippedLocal: string[] = []
  const updates: ComponentUpdate[] = []
  const errors: ComponentError[] = []

  const targets =
    options.lane === 'daily'
      ? options.inventory.components
      : options.inventory.components.filter((c) => c.lane === 'hourly')

  for (const c of targets) {
    if (c.upstream.type === 'local') {
      skippedLocal.push(c.id)
      continue
    }
    checked.push(c.id)
    try {
      let result: SingleCheckResult = { update: null }
      switch (c.upstream.type) {
        case 'github-release':
          result = await checkGitHubRelease(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
            options.githubToken,
            options.verifyDownloads,
          )
          break
        case 'nodejs-dist':
          result = await checkNodeDist(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
          )
          break
        case 'kernel-org':
          result = await checkKernelOrg(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
          )
          break
        case 'npm':
          result = await checkNpm(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
          )
          break
        case 'pypi':
          result = await checkPypi(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
            options.verifyDownloads,
          )
          break
        case 'oci-image':
          result = await checkOciImage(
            c,
            inputCache,
            seenCheckUrls,
            fetchImpl,
            timeoutMs,
          )
          break
      }
      if (result.update) {
        updates.push(
          result.validator
            ? { ...result.update, cacheUrl: result.validator.url }
            : result.update,
        )
        if (result.validator) {
          pendingCache[result.validator.url] = result.validator.entry
        }
      } else {
        upToDate.push(c.id)
        if (result.validator) {
          safeCache[result.validator.url] = result.validator.entry
        }
      }
    } catch (e) {
      const kind =
        e instanceof DigestMismatchError ? 'digest-mismatch' : 'upstream-error'
      errors.push({
        id: c.id,
        name: c.name,
        kind,
        reason: (e as Error).message,
      })
    }
  }

  return {
    lane: options.lane,
    checked,
    upToDate,
    skippedLocal,
    updates,
    errors,
    cache: safeCache,
    pendingCache,
  }
}

/** Return a new inventory with `updates` applied (validated against the schema). */
export function applyUpdates(
  inventory: GuestComponents,
  updates: ComponentUpdate[],
): GuestComponents {
  const byId = new Map(updates.map((u) => [u.id, u]))
  const next: GuestComponents = {
    schemaVersion: inventory.schemaVersion,
    components: inventory.components.map((c) => {
      const u = byId.get(c.id)
      if (!u) return c
      return {
        ...c,
        version: u.toVersion,
        ...(u.sha256 ? { sha256: u.sha256 } : {}),
      }
    }),
  }
  return guestComponentsSchema.parse(next)
}

export function laneBranchPrefix(lane: UpdateLane): string {
  return `mirab-updater/guest-${lane}-`
}

export function formatPrTitle(ids: string[]): string {
  return `Guest: update ${ids.join(', ')}`
}

function updateFromText(u: ComponentUpdate): string {
  return u.fromLabel ?? u.fromVersion
}

function updateToText(u: ComponentUpdate): string {
  return u.toLabel ?? u.toVersion
}

export function formatPrBody(
  lane: UpdateLane,
  updates: ComponentUpdate[],
  errors: ComponentError[],
  lockChanges: LockChange[] = [],
): string {
  const lines: string[] = [
    `Automated guest component update check (\`${lane}\` lane).`,
    '',
    '## Updates',
    '',
    '| Component | From | To | Digest source |',
    '|---|---|---|---|',
  ]
  for (const u of updates) {
    const source =
      u.digestSource === 'upstream'
        ? 'upstream published digest'
        : u.digestSource === 'lockfile'
          ? 'registry integrity, regenerated bun.lock'
          : 'downloaded & hashed locally'
    lines.push(
      `| ${u.name} (\`${u.id}\`) | \`${updateFromText(u)}\` | \`${updateToText(u)}\` | ${source} |`,
    )
  }

  const downloadedNotes = updates.flatMap((u) =>
    u.digestNotes.map((n) => `- **${u.id}**: ${n}`),
  )
  if (downloadedNotes.length > 0) {
    lines.push('', '### Locally hashed digests', '', ...downloadedNotes)
  }
  lines.push(...formatLockChanges(lockChanges))

  if (errors.length > 0) {
    lines.push('', '## Skipped sources (errors)', '')
    for (const err of errors) {
      lines.push(`- **${err.id}** (${err.kind}): ${err.reason}`)
    }
  }

  lines.push('', 'Refs addiscorp/aps#29')
  return lines.join('\n') + '\n'
}

/** Append a new update run section to an existing PR body so earlier warnings are preserved. */
export function mergePrBody(existingBody: string, nextBody: string): string {
  const prev = existingBody.trim()
  const next = nextBody.trim()
  if (!prev) return `${next}\n`
  return `${prev}\n\n---\n\n${next}\n`
}

/** Insert a guest-component bump bullet under `## <mirabVersion>` -> `### Changed` in CHANGELOG.md. */
export function updateChangelog(
  changelogText: string,
  mirabVersion: string,
  updates: Pick<
    ComponentUpdate,
    'id' | 'name' | 'fromVersion' | 'toVersion' | 'fromLabel' | 'toLabel'
  >[],
): string {
  if (updates.length === 0) return changelogText
  const items = updates.map(
    (u) =>
      `${u.name} (\`${u.fromLabel ?? u.fromVersion}\` -> \`${u.toLabel ?? u.toVersion}\`)`,
  )
  const bullet = `- **Guest image (\`guest-agent/components.json\`)**: updated ${items.join(', ')}.`

  const lines = changelogText.split('\n')
  const escaped = mirabVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const versionRe = new RegExp(`^## v?${escaped}(\\s.*)?$`)
  const sectionStart = lines.findIndex((l) => versionRe.test(l.trimEnd()))
  if (sectionStart < 0) {
    throw new Error(`CHANGELOG.md has no "## ${mirabVersion}" section`)
  }
  let sectionEnd = lines.findIndex((l, i) => i > sectionStart && /^## /.test(l))
  if (sectionEnd < 0) sectionEnd = lines.length

  const changedIdx = lines.findIndex(
    (l, i) => i > sectionStart && i < sectionEnd && l.trim() === '### Changed',
  )

  if (changedIdx >= 0) {
    let insertAt = changedIdx + 1
    while (
      insertAt < sectionEnd &&
      !/^### /.test(lines[insertAt] ?? '') &&
      !/^## /.test(lines[insertAt] ?? '')
    ) {
      insertAt++
    }
    while (insertAt > changedIdx + 1 && lines[insertAt - 1]?.trim() === '') {
      insertAt--
    }
    lines.splice(insertAt, 0, bullet)
  } else {
    let insertAt = sectionStart + 1
    while (insertAt < sectionEnd && lines[insertAt]?.trim() === '') {
      insertAt++
    }
    lines.splice(insertAt, 0, '### Changed', '', bullet, '')
  }
  return lines.join('\n')
}

export function formatStepSummary(
  summary: CheckSummary,
  prResult?: SyncPrResult,
  prPlan?: PrStatePlan,
): string {
  const lines: string[] = [
    `## Guest update check (\`${summary.lane}\` lane)`,
    '',
    `- Checked: ${summary.checked.length > 0 ? summary.checked.map((id) => `\`${id}\``).join(', ') : '_none_'}`,
    `- Up to date: ${summary.upToDate.length}`,
    `- Updates proposed: ${summary.updates.length}`,
    `- Errors: ${summary.errors.length}`,
  ]
  if (summary.updates.length > 0) {
    lines.push(
      '',
      '### Updates',
      '',
      '| Component | From | To | Digest source |',
      '|---|---|---|---|',
    )
    for (const u of summary.updates) {
      lines.push(
        `| ${u.name} (\`${u.id}\`) | \`${updateFromText(u)}\` | \`${updateToText(u)}\` | ${u.digestSource} |`,
      )
    }
  }
  if (summary.errors.length > 0) {
    lines.push('', '### Errors', '')
    for (const err of summary.errors) {
      lines.push(`- **${err.id}** (\`${err.kind}\`): ${err.reason}`)
    }
  }
  if (prPlan && !prResult) {
    lines.push(
      '',
      `- Actionable updates: ${prPlan.hasUpdates ? 'yes' : 'no'}`,
      `- Refresh needed: ${prPlan.needsRefresh ? 'yes' : 'no'}`,
    )
    if (prPlan.skippedDuplicates.length > 0) {
      lines.push(
        `- Skipped (already open in other lane): ${prPlan.skippedDuplicates.map((id) => `\`${id}\``).join(', ')}`,
      )
    }
    if (prPlan.skippedRejected.length > 0) {
      lines.push(
        `- Skipped (previously closed/rejected): ${prPlan.skippedRejected.map((id) => `\`${id}\``).join(', ')}`,
      )
    }
    if (prPlan.warnings.length > 0) {
      lines.push('', '### Warnings', '')
      for (const w of prPlan.warnings) {
        lines.push(`- ${w}`)
      }
    }
  }
  if (prResult) {
    lines.push(
      '',
      `- Pull request: **${prResult.action}**${prResult.pr ? ` (${prResult.pr})` : ''}`,
    )
    if (prResult.skippedDuplicates && prResult.skippedDuplicates.length > 0) {
      lines.push(
        `- Skipped (already open in other lane): ${prResult.skippedDuplicates.map((id) => `\`${id}\``).join(', ')}`,
      )
    }
    if (prResult.skippedRejected && prResult.skippedRejected.length > 0) {
      lines.push(
        `- Skipped (previously closed/rejected): ${prResult.skippedRejected.map((id) => `\`${id}\``).join(', ')}`,
      )
    }
    if (prResult.reason) {
      lines.push(`- Note: ${prResult.reason}`)
    }
    if (prResult.warnings && prResult.warnings.length > 0) {
      lines.push('', '### Warnings', '')
      for (const w of prResult.warnings) {
        lines.push(`- ${w}`)
      }
    }
    if (prResult.nonBotCommits && prResult.nonBotCommits.length > 0) {
      lines.push('', '### Non-bot commits blocking branch regeneration', '')
      for (const c of prResult.nonBotCommits) {
        lines.push(
          `- \`${c.sha.slice(0, 12)}\` ${c.authorName} <${c.authorEmail}>: ${c.subject}`,
        )
      }
    }
  }
  return lines.join('\n') + '\n'
}

export const DEFAULT_UPDATER_BOT_LOGIN = 'mirab-updater[bot]'
export const BLOCKED_COMMENT_MARKER = '<!-- mirab-updater:blocked -->'

const REFRESH_TRIGGER_PATHS = [
  'CHANGELOG.md',
  'guest-agent/components.json',
  'guest-agent/tools',
]

export interface OpenPrInfo {
  number: number
  title: string
  headRefName: string
  isCrossRepository: boolean
  state?: string
  body?: string
}

export interface ClosedPrInfo extends OpenPrInfo {
  mergedAt?: string | null
}

export function otherLane(lane: UpdateLane): UpdateLane {
  return lane === 'hourly' ? 'daily' : 'hourly'
}

export function isAnyLaneBranch(branch: string): boolean {
  return (
    branch.startsWith(laneBranchPrefix('hourly')) ||
    branch.startsWith(laneBranchPrefix('daily'))
  )
}

export function findLanePrs(
  openPrs: OpenPrInfo[],
  lane: UpdateLane,
): OpenPrInfo[] {
  const prefix = laneBranchPrefix(lane)
  return openPrs.filter(
    (pr) =>
      pr.isCrossRepository === false &&
      pr.headRefName.startsWith(prefix) &&
      (pr.state === undefined || pr.state === 'OPEN'),
  )
}

export function findLanePr(
  openPrs: OpenPrInfo[],
  lane: UpdateLane,
): OpenPrInfo | undefined {
  return findLanePrs(openPrs, lane)[0]
}

export function findClosedUnmergedLanePrs(
  closedPrs: ClosedPrInfo[],
): ClosedPrInfo[] {
  return closedPrs.filter(
    (pr) =>
      pr.isCrossRepository === false &&
      isAnyLaneBranch(pr.headRefName) &&
      !pr.mergedAt &&
      (pr.state === undefined || pr.state === 'CLOSED'),
  )
}

export interface CommitAuthorInfo {
  sha: string
  authorName: string
  authorEmail: string
  committerName: string
  committerEmail: string
  subject: string
}

/**
 * True only for the configured updater GitHub App bot identity (by default
 * `mirab-updater[bot]`). Any other `[bot]` (e.g. `claude[bot]`,
 * `github-actions[bot]`, Copilot) is treated as a non-updater commit and
 * blocks regeneration just like a person.
 */
export function isBotIdentity(
  name: string,
  email: string,
  updaterBotLogin: string = DEFAULT_UPDATER_BOT_LOGIN,
): boolean {
  const expected = updaterBotLogin.trim()
  if (!expected) return false
  const n = name.trim()
  if (n !== expected) return false
  const e = email.trim().toLowerCase()
  const expectedLower = expected.toLowerCase()
  const suffix = `${expectedLower}@users.noreply.github.com`
  if (e === suffix) return true
  if (!e.endsWith(`+${suffix}`)) return false
  const idPart = e.slice(0, e.length - `+${suffix}`.length)
  return /^\d+$/.test(idPart)
}

export function isBotCommit(
  c: CommitAuthorInfo,
  updaterBotLogin: string = DEFAULT_UPDATER_BOT_LOGIN,
): boolean {
  return (
    isBotIdentity(c.authorName, c.authorEmail, updaterBotLogin) &&
    isBotIdentity(c.committerName, c.committerEmail, updaterBotLogin)
  )
}

export function parseGitLogCommits(output: string): CommitAuthorInfo[] {
  if (!output.trim()) return []
  const commits: CommitAuthorInfo[] = []
  for (const record of output.split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const [
      sha,
      authorName,
      authorEmail,
      committerName,
      committerEmail,
      subject,
    ] = trimmed.split('\x1f')
    if (!sha) continue
    commits.push({
      sha,
      authorName: authorName ?? '',
      authorEmail: authorEmail ?? '',
      committerName: committerName ?? '',
      committerEmail: committerEmail ?? '',
      subject: subject ?? '',
    })
  }
  return commits
}

export function findNonBotCommits(
  root: string,
  baseRef: string,
  headRef: string,
  updaterBotLogin: string = DEFAULT_UPDATER_BOT_LOGIN,
): CommitAuthorInfo[] {
  const out = runCmd(
    [
      'git',
      'log',
      '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1e',
      `${baseRef}..${headRef}`,
    ],
    root,
  )
  return parseGitLogCommits(out).filter((c) => !isBotCommit(c, updaterBotLogin))
}

function runCmdRaw(argv: string[], cwd: string): string {
  const r = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })
  if (r.status !== 0) {
    throw new Error(
      `${argv.join(' ')} exited ${r.status ?? r.signal}: ${r.stderr || r.stdout}`,
    )
  }
  return r.stdout
}

function runCmd(argv: string[], cwd: string): string {
  return runCmdRaw(argv, cwd).trim()
}

function tryRunCmd(argv: string[], cwd: string): string | null {
  const r = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    encoding: 'utf8',
    env: process.env,
  })
  return r.status === 0 ? r.stdout.trim() : null
}

function readInventoryAtRef(root: string, ref: string): GuestComponents {
  return guestComponentsSchema.parse(
    JSON.parse(
      runCmd(['git', 'show', `${ref}:guest-agent/components.json`], root),
    ),
  )
}

function listOpenPrs(root: string): OpenPrInfo[] {
  return JSON.parse(
    runCmd(
      [
        'gh',
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '200',
        '--json',
        'number,title,headRefName,isCrossRepository,state,body',
      ],
      root,
    ),
  ) as OpenPrInfo[]
}

function listClosedPrs(root: string): ClosedPrInfo[] {
  return JSON.parse(
    runCmd(
      [
        'gh',
        'pr',
        'list',
        '--state',
        'closed',
        '--limit',
        '100',
        '--json',
        'number,title,headRefName,isCrossRepository,state,mergedAt,body',
      ],
      root,
    ),
  ) as ClosedPrInfo[]
}

export function diffComponents(
  baseInventory: GuestComponents,
  headInventory: GuestComponents,
): ComponentUpdate[] {
  const baseById = new Map(baseInventory.components.map((c) => [c.id, c]))
  const changed: ComponentUpdate[] = []
  for (const c of headInventory.components) {
    const b = baseById.get(c.id)
    if (!b) continue
    const versionChanged = b.version !== c.version
    const shaChanged =
      JSON.stringify(b.sha256 ?? null) !== JSON.stringify(c.sha256 ?? null)
    if (!versionChanged && !shaChanged) continue
    const baseIndex = b.sha256?.index?.slice(0, 12)
    const headIndex = c.sha256?.index?.slice(0, 12)
    changed.push({
      id: c.id,
      name: c.name,
      fromVersion: b.version,
      toVersion: c.version,
      ...(!versionChanged && baseIndex && headIndex
        ? {
            fromLabel: `${b.version} (sha256:${baseIndex})`,
            toLabel: `${c.version} (sha256:${headIndex})`,
          }
        : {}),
      ...(c.sha256 ? { sha256: c.sha256 } : {}),
      digestSource: c.install ? 'lockfile' : 'upstream',
      digestNotes: [],
    })
  }
  return changed
}

/** Runs `bun install --lockfile-only` in `dir` (its package.json is there),
 *  resolving against the registry and writing bun.lock. Tests pass a stand-in. */
export type Relock = (dir: string) => void

export const bunRelock: Relock = (dir) => {
  // The Bun running this script: the pinned Bun the PR leaves in the
  // inventory (the relock job sets it up from the proposal, with no write
  // token), the same one that installs the lockfile in the image. Its registry requests carry
  // Bun's own User-Agent (Bun/<version>): Bun has no setting for it.
  const r = spawnSync(
    process.execPath,
    ['install', '--lockfile-only', '--ignore-scripts', '--no-progress'],
    { cwd: dir, encoding: 'utf8' },
  )
  if (r.status !== 0) {
    throw new UpstreamError(
      `bun install --lockfile-only failed (${r.status ?? r.signal}): ${(r.stderr || r.stdout).trim()}`,
    )
  }
}

export interface ToolFiles {
  dir: string
  packageJson: string
  lock: string
}

/** What a relock changed in one tool's package set, for the PR body. */
export interface LockChange {
  id: string
  dir: string
  /** The Bun that wrote the lockfile. */
  bun: string
  added: string[]
  removed: string[]
  /** Packages that declare install scripts (none runs while the tool's
   *  trustedDependencies is empty). */
  installScripts: string[]
}

/**
 * A tool update is a new version in its package.json and a lockfile made for
 * it. Each lockfile-installed component is relocked when its version in
 * `next` differs from `base`, and every one is when the pinned Bun moves (a
 * lockfile is what that Bun writes: Bun 1.4.0 wrote no libc fields). For
 * each: write its package.json (from `readFile(<dir>/package.json)`, the
 * version swapped) into a scratch directory, `relock` there with the Bun
 * `next` pins (`bun`, the one running this, must be it), check the package
 * set is still the tool's own and its platform packages, and list the new
 * lockfile's packages in the inventory. Returns that inventory, the files to
 * commit, and what changed.
 */
export function relockTools(
  root: string,
  base: GuestComponents,
  next: GuestComponents,
  readFile: (path: string) => string,
  relock: Relock = bunRelock,
  bun: string = process.versions.bun,
  registries: string[] = NPM_REGISTRIES,
): { inventory: GuestComponents; files: ToolFiles[]; changes: LockChange[] } {
  const baseById = new Map(base.components.map((c) => [c.id, c]))
  const pinnedBun = next.components.find((c) => c.id === 'bun')?.version
  const bunMoved = baseById.get('bun')?.version !== pinnedBun
  const files: ToolFiles[] = []
  const changes: LockChange[] = []
  const components = next.components.map((c) => {
    if (!c.install || c.upstream.type !== 'npm') return c
    const was = baseById.get(c.id)
    if (was?.version === c.version && !bunMoved) return c
    if (bun !== pinnedBun) {
      throw new Error(
        `relocking ${c.id} needs the pinned Bun ${pinnedBun}, but this is Bun ${bun}`,
      )
    }
    const packageJson = toolPackageJson(
      readFile(`${c.install.dir}/package.json`),
      c.upstream.package,
      c.version,
    )
    mkdirSync(join(root, '.tmp'), { recursive: true })
    const scratch = mkdtempSync(join(root, '.tmp', `relock-${c.id}-`))
    try {
      writeFileSync(join(scratch, 'package.json'), packageJson)
      relock(scratch)
      const lock = readFileSync(join(scratch, 'bun.lock'), 'utf8')
      checkToolLock(
        lock,
        packageJson,
        c.upstream.package,
        c.install.dir,
        registries,
      )
      const packages = lockedPackages(lock, c.upstream.package)
      const before = new Set((was?.install?.packages ?? []).map((p) => p.name))
      const after = new Set(packages.map((p) => p.name))
      changes.push({
        id: c.id,
        dir: c.install.dir,
        bun,
        added: [...after].filter((n) => !before.has(n)),
        removed: [...before].filter((n) => !after.has(n)),
        installScripts: packages
          .filter((p) => p.hasInstallScript)
          .map((p) => p.name),
      })
      files.push({ dir: c.install.dir, packageJson, lock })
      return { ...c, install: { ...c.install, packages } }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
  return {
    inventory: guestComponentsSchema.parse({ ...next, components }),
    files,
    changes,
  }
}

/**
 * Lockfiles made ahead of the propose job, by the relock job. The Bun a lane
 * pins may be a release nobody has reviewed: it runs only inside a container
 * that sees nothing but the scratch directory and the registry
 * (containerRelock), never on a runner that holds a token. `locks` maps the
 * sha256 of each package.json relocked to the bun.lock written for it; `bun`
 * is the Bun that wrote them.
 */
export const preparedLocksSchema = z.object({
  bun: z.string().regex(PLAIN_SEMVER_RE),
  locks: z.record(z.string().regex(/^[0-9a-f]{64}$/), z.string()),
})
export type PreparedLocks = z.infer<typeof preparedLocksSchema>

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Wraps `relock`, recording each lockfile it writes under its package.json,
 *  and relocking each package.json once per run (APS 29 §6: one registry
 *  resolution per tool per run). */
export function recordingRelock(
  relock: Relock,
  into: PreparedLocks['locks'],
): Relock {
  return (dir) => {
    const key = sha256Hex(readFileSync(join(dir, 'package.json')))
    const done = into[key]
    if (done !== undefined) {
      writeFileSync(join(dir, 'bun.lock'), done)
      return
    }
    relock(dir)
    into[key] = readFileSync(join(dir, 'bun.lock'), 'utf8')
  }
}

/** A relock that runs no Bun: it writes the lockfile the relock job made for
 *  this exact package.json, and refuses one it did not make. relockTools still
 *  checks what it gets (checkToolLock). */
export function preparedRelock(prepared: PreparedLocks): Relock {
  return (dir) => {
    const key = sha256Hex(readFileSync(join(dir, 'package.json')))
    const lock = prepared.locks[key]
    if (lock === undefined) {
      throw new UpstreamError(
        `the relock job made no lockfile for this package.json (sha256 ${key}); the lane changed between the two jobs, the next run retries`,
      )
    }
    writeFileSync(join(dir, 'bun.lock'), lock)
  }
}

/**
 * The relock job: relock the tools `target` (the check job's plan, the
 * inventory propose will commit) moves against `main`, with the Bun `target`
 * pins, and record the lockfiles. `relock` runs that Bun; in the workflow it
 * is containerRelock.
 */
export function prepareLocks(
  root: string,
  main: GuestComponents,
  target: GuestComponents,
  readFile: (path: string) => string,
  relock: Relock,
  registries: string[] = NPM_REGISTRIES,
): PreparedLocks {
  const bun = target.components.find((c) => c.id === 'bun')?.version
  if (!bun) throw new Error('the target inventory pins no Bun')
  const locks: PreparedLocks['locks'] = {}
  relockTools(
    root,
    main,
    target,
    readFile,
    recordingRelock(relock, locks),
    bun,
    registries,
  )
  return preparedLocksSchema.parse({ bun, locks })
}

/** The image the proposed Bun runs in: Ubuntu as the guest image pins it, by
 *  digest (its OCI index). */
export function relockImage(inventory: GuestComponents): string {
  const ubuntu = inventory.components.find((c) => c.id === 'ubuntu')
  const digest = ubuntu?.sha256?.index
  if (!digest) throw new Error('the inventory pins no Ubuntu image digest')
  return `docker.io/library/ubuntu@sha256:${digest}`
}

/**
 * `docker create` for one relock: `bun install --lockfile-only` in /work (the
 * scratch dir, copied in), with the Bun copied in at /usr/local/bin/bun.
 * Nothing from the host is mounted (package.json and the Bun go in, and
 * bun.lock comes out as a tar stream, by `docker cp`), no environment from
 * the runner (docker passes none it isn't given), no capabilities, no
 * privilege gain, the runner's own uid, capped memory and processes, and a
 * label the workflow sweeps by. Its network is docker's default bridge: it
 * reaches the registry, and also anything else the runner's network does
 * (the docker host included), which is why the relock job runs only on a
 * throwaway GitHub-hosted VM. Limiting it to the npm registry alone would
 * need a proxy or firewall rules; not done.
 */
export function containerCreateArgs(
  image: string,
  uid: number,
  gid: number,
): string[] {
  return [
    'create',
    '--label',
    RELOCK_LABEL,
    '--memory',
    '2g',
    '--pids-limit',
    '256',
    '--user',
    `${uid}:${gid}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-e',
    'HOME=/tmp',
    image,
    '/usr/local/bin/bun',
    'install',
    '--cwd',
    '/work',
    '--lockfile-only',
    '--ignore-scripts',
    '--no-progress',
  ]
}

/** The Bun `target` pins, for linux-x64: its release zip from GitHub, checked
 *  against the sha256 the inventory carries, unpacked into `into`. */
export async function fetchPinnedBun(
  target: GuestComponents,
  into: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const c = target.components.find((x) => x.id === 'bun')
  if (!c || c.upstream.type !== 'github-release')
    throw new Error('the target inventory pins no Bun release')
  const asset = c.upstream.assets?.x64
  const want = c.sha256?.x64
  if (!asset || !want) throw new Error('the pinned Bun has no linux-x64 asset')
  const url = `https://github.com/${c.upstream.repo}/releases/download/${c.upstream.tagPrefix}${c.version}/${asset}`
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': USER_AGENT },
  })
  if (!res.ok) throw new UpstreamError(`${url}: HTTP ${res.status}`)
  const zip = Buffer.from(await res.arrayBuffer())
  const got = sha256Hex(zip)
  if (got !== want)
    throw new DigestMismatchError(
      `${url}: sha256 ${got} is not the pinned ${want}`,
    )
  mkdirSync(into, { recursive: true })
  const zipPath = join(into, asset)
  writeFileSync(zipPath, zip)
  const r = spawnSync('unzip', ['-o', '-j', '-q', zipPath, '*/bun', '-d', into])
  if (r.status !== 0)
    throw new Error(`unzip ${asset} failed: ${r.stderr?.toString() ?? ''}`)
  rmSync(zipPath)
  return join(into, 'bun')
}

/** fetchPinnedBun, when relockTools will relock anything for `target`
 *  (a tool's version moved, or the Bun did); undefined otherwise. */
export async function fetchPinnedBunIfNeeded(
  main: GuestComponents,
  target: GuestComponents,
  into: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const bunOf = (inv: GuestComponents) =>
    inv.components.find((c) => c.id === 'bun')?.version
  const moved =
    bunOf(main) !== bunOf(target) ||
    toolSpecs(target).some(
      (t) => main.components.find((c) => c.id === t.id)?.version !== t.version,
    )
  return moved ? fetchPinnedBun(target, into, fetchImpl) : undefined
}

/** The largest bun.lock taken out of a relock container. */
export const MAX_RELOCK_LOCK_BYTES = 2 * 1024 * 1024

/** A relock container is killed, and removed, after this long. */
export const RELOCK_TIMEOUT_MS = 5 * 60_000

/**
 * The one file `docker cp <id>:<path> -` streams, as a tar archive: the
 * bytes of a regular file of at most `max` bytes, or a refusal that never
 * quotes the file. A symlink (which docker cp copies as a link, never
 * following it), a directory or a device is refused, so nothing on the
 * runner is ever read through a name the container chose.
 */
export function regularFileFromTar(
  tar: Buffer,
  max: number,
  name = 'bun.lock',
): Buffer {
  let at = 0
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512)
    if (header.every((b) => b === 0)) break
    const size = parseInt(
      header
        .subarray(124, 136)
        .toString('latin1')
        .replace(/\0.*$/s, '')
        .trim() || '0',
      8,
    )
    const type = String.fromCharCode(header[156] || 0x30)
    const entry = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const body = at + 512
    if (type === 'x' || type === 'g' || entry.replace(/^\.\//, '') !== name) {
      // A PAX header, or another entry (an archiver's metadata): skip it.
      at = body + Math.ceil(size / 512) * 512
      continue
    }
    if (type !== '0' && type !== '\0')
      throw new UpstreamError(
        `the relock container's bun.lock is not a regular file (tar type ${JSON.stringify(type)}); refused`,
      )
    if (!Number.isFinite(size) || size > max)
      throw new UpstreamError(
        `the relock container's bun.lock is over ${max} bytes; refused`,
      )
    if (body + size > tar.length)
      throw new UpstreamError("the relock container's bun.lock is cut short")
    return Buffer.from(tar.subarray(body, body + size))
  }
  throw new UpstreamError('the relock container left no bun.lock')
}

/**
 * Removes container `id` once this process is gone, however it goes: a
 * detached watcher that waits for this pid to end, then `docker rm -f`s it.
 * A job that is cancelled or times out sends SIGTERM (or SIGKILL) while this
 * process may be blocked in a synchronous `docker start`, where no handler
 * of its own could run; the default SIGTERM ends it at once, and the
 * watcher removes what it left. After a normal relock the container is
 * already gone, and the watcher's remove is a no-op.
 */
function reapWhenGone(id: string) {
  spawn(
    'sh',
    [
      '-c',
      'while kill -0 "$1" 2>/dev/null; do sleep 1; done; docker rm -f "$2" >/dev/null 2>&1',
      'reaper',
      String(process.pid),
      id,
    ],
    { detached: true, stdio: 'ignore', env: process.env },
  ).unref()
}

/** The label every relock container carries: the workflow's always-run
 *  sweep removes any by it. */
export const RELOCK_LABEL = 'gg.addis.mirab.relock'

/** Relock inside a container (containerCreateArgs) with the Bun at `bun`. */
export function containerRelock(
  bun: string,
  image: string,
  o: { timeoutMs?: number; maxLockBytes?: number } = {},
): Relock {
  const timeoutMs = o.timeoutMs ?? RELOCK_TIMEOUT_MS
  const max = o.maxLockBytes ?? MAX_RELOCK_LOCK_BYTES
  const docker = (args: string[], more: { timeout?: number } = {}) => {
    const r = spawnSync('docker', args, {
      encoding: 'utf8',
      maxBuffer: 1 << 20,
      ...more,
    })
    // A timeout kills the docker CLI, which may still exit 0: r.error says so.
    if (r.error || r.status !== 0)
      throw new UpstreamError(
        `docker ${args[0]} failed (${r.error ? r.error.message : (r.status ?? r.signal)}): ${(r.stderr || '').trim().slice(0, 2000)}`,
      )
    return r.stdout.trim()
  }
  return (dir) => {
    const id = docker(
      containerCreateArgs(
        image,
        process.getuid?.() ?? 0,
        process.getgid?.() ?? 0,
      ),
    )
    reapWhenGone(id)
    try {
      // -a keeps the runner's uid, the one the container runs as; /work
      // doesn't exist yet, so it is created as this copy, owned by that uid.
      docker(['cp', '-a', dir, `${id}:/work`])
      docker(['cp', '-a', bun, `${id}:/usr/local/bin/bun`])
      // A hard limit: past it the start is killed and the container removed.
      docker(['start', '-a', id], { timeout: timeoutMs })
      // Out as a tar stream, never as a file on the runner: a link stays a
      // link in the archive and is refused, and nothing larger than the cap
      // is buffered.
      const out = spawnSync('docker', ['cp', `${id}:/work/bun.lock`, '-'], {
        maxBuffer: max + 64 * 1024,
        timeout: 60_000,
      })
      if (out.error || out.status !== 0)
        throw new UpstreamError(
          out.error && /maxBuffer|ENOBUFS/.test(out.error.message)
            ? `the relock container's bun.lock is over ${max} bytes; refused`
            : `docker cp of bun.lock failed (${out.error?.message ?? out.status})`,
        )
      writeFileSync(
        join(dir, 'bun.lock'),
        regularFileFromTar(out.stdout, max),
        {
          flag: 'w',
        },
      )
    } finally {
      spawnSync('docker', ['rm', '-f', id], { timeout: 30_000 })
    }
  }
}

/** The exit code of a propose run: a blocked lane whose comment is posted has
 *  said what a person must do, and is not a failure every hour. */
export const proposeExitCode = (r: SyncPrResult): number =>
  r.action === 'blocked' && !r.commented ? 1 : 0

/** The PR body's account of each regenerated lockfile. */
export function formatLockChanges(changes: LockChange[]): string[] {
  if (changes.length === 0) return []
  const list = (xs: string[]) => xs.map((x) => `\`${x}\``).join(', ')
  const lines = ['', '### Lockfiles regenerated', '']
  for (const c of changes) {
    const moved = [
      ...(c.added.length ? [`added ${list(c.added)}`] : []),
      ...(c.removed.length ? [`removed ${list(c.removed)}`] : []),
    ]
    lines.push(
      `- **${c.id}** (\`${c.dir}/bun.lock\`, Bun ${c.bun}): ${moved.length ? moved.join('; ') : 'the same packages, new versions'}`,
    )
    if (c.installScripts.length) {
      lines.push(
        `  - declare install scripts, which do not run (no trustedDependencies): ${list(c.installScripts)}`,
      )
    }
  }
  lines.push(
    '',
    "Bun's registry requests for a relock carry Bun's own User-Agent; Bun has no setting for it.",
  )
  return lines
}

/**
 * Return true if the other lane's open PR touches `update.id` at any version.
 * One owner per component: the lane holding that component bumps it on its
 * own next run so two open PRs never race on the same component.
 */
export function isUpdateCoveredByPending(
  update: ComponentUpdate,
  otherPending: ComponentUpdate[],
): boolean {
  return otherPending.some((p) => p.id === update.id)
}

export function filterUpdatesCoveredByOtherLane(
  updates: ComponentUpdate[],
  otherLanePending: ComponentUpdate[],
): { kept: ComponentUpdate[]; skipped: ComponentUpdate[] } {
  const kept: ComponentUpdate[] = []
  const skipped: ComponentUpdate[] = []
  for (const u of updates) {
    if (isUpdateCoveredByPending(u, otherLanePending)) {
      skipped.push(u)
    } else {
      kept.push(u)
    }
  }
  return { kept, skipped }
}

export interface RejectedComponentUpdate {
  id: string
  toVersion: string
  toLabel?: string
  sha256?: Record<string, string>
}

export function parseUpdatesFromPrBody(
  body: string | undefined,
): RejectedComponentUpdate[] {
  if (!body) return []
  const rejected: RejectedComponentUpdate[] = []
  const rowRe =
    /^\|\s*[^|]*\(`([a-z0-9][a-z0-9-]*)`\)\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/
  for (const line of body.split('\n')) {
    const m = rowRe.exec(line.trim())
    if (!m) continue
    const id = m[1]!
    const toText = m[3]!.trim()
    if (PEP440_FINAL_RE.test(toText)) {
      rejected.push({ id, toVersion: toText })
    } else {
      const labelMatch = /^(\d+(?:\.\d+)+)\s+\(sha256:([0-9a-f]{12})\)$/i.exec(
        toText,
      )
      if (labelMatch) {
        rejected.push({
          id,
          toVersion: labelMatch[1]!,
          toLabel: toText,
        })
      }
    }
  }
  return rejected
}

export function isUpdateRejected(
  update: ComponentUpdate,
  rejected: RejectedComponentUpdate[],
): boolean {
  for (const r of rejected) {
    if (r.id !== update.id) continue
    if (update.fromVersion !== update.toVersion) {
      if (compareVersions(update.toVersion, r.toVersion) <= 0) return true
    } else {
      const cmp = compareVersions(update.toVersion, r.toVersion)
      if (cmp < 0) return true
      if (cmp === 0) {
        if (
          r.sha256 &&
          update.sha256 &&
          JSON.stringify(r.sha256) === JSON.stringify(update.sha256)
        ) {
          return true
        }
        if (r.toLabel && updateToText(update) === r.toLabel) {
          return true
        }
        if (
          r.sha256?.index &&
          update.sha256?.index &&
          r.sha256.index === update.sha256.index
        ) {
          return true
        }
      }
    }
  }
  return false
}

export function filterRejectedUpdates(
  updates: ComponentUpdate[],
  rejected: RejectedComponentUpdate[],
): { kept: ComponentUpdate[]; skipped: ComponentUpdate[] } {
  const kept: ComponentUpdate[] = []
  const skipped: ComponentUpdate[] = []
  for (const u of updates) {
    if (isUpdateRejected(u, rejected)) {
      skipped.push(u)
    } else {
      kept.push(u)
    }
  }
  return { kept, skipped }
}

/**
 * Drop any proposed update whose target version is lower than or equal to
 * current `main` (or, for digest-only updates, whose version disagrees with
 * `main` or whose sha256 already matches `main`).
 */
export function filterUpdatesAgainstMain(
  mainInventory: GuestComponents,
  updates: ComponentUpdate[],
): ComponentUpdate[] {
  const mainById = new Map(mainInventory.components.map((c) => [c.id, c]))
  const kept: ComponentUpdate[] = []
  for (const u of updates) {
    const mainComp = mainById.get(u.id)
    if (!mainComp) continue
    const cmp = compareVersions(mainComp.version, u.toVersion)
    if (u.fromVersion !== u.toVersion) {
      if (cmp >= 0) continue
      kept.push({ ...u, fromVersion: mainComp.version })
    } else {
      if (cmp !== 0) continue
      if (
        JSON.stringify(mainComp.sha256 ?? null) ===
        JSON.stringify(u.sha256 ?? null)
      ) {
        continue
      }
      const mainIndex = mainComp.sha256?.index?.slice(0, 12)
      kept.push({
        ...u,
        fromVersion: mainComp.version,
        ...(mainIndex && u.sha256?.index
          ? {
              fromLabel: `${mainComp.version} (sha256:${mainIndex})`,
              toLabel: `${u.toVersion} (sha256:${u.sha256.index.slice(0, 12)})`,
            }
          : {}),
      })
    }
  }
  return kept
}

/**
 * Combine pending updates already on a lane branch with newly detected updates,
 * dropping any pending or new update already superseded by (or lower/equal to)
 * `mainInventory`.
 */
export function combinePendingAndNewUpdates(
  mainInventory: GuestComponents,
  pendingUpdates: ComponentUpdate[],
  newUpdates: ComponentUpdate[],
): ComponentUpdate[] {
  const byId = new Map<string, ComponentUpdate>()

  for (const p of filterUpdatesAgainstMain(mainInventory, pendingUpdates)) {
    byId.set(p.id, p)
  }

  for (const u of filterUpdatesAgainstMain(mainInventory, newUpdates)) {
    const existing = byId.get(u.id)
    if (!existing) {
      byId.set(u.id, u)
      continue
    }
    if (compareVersions(u.toVersion, existing.toVersion) >= 0) {
      byId.set(u.id, u)
    }
  }

  const ordered: ComponentUpdate[] = []
  for (const c of mainInventory.components) {
    const u = byId.get(c.id)
    if (u) ordered.push(u)
  }
  return ordered
}

export function doesBranchNeedRefresh(
  root: string,
  mergeBase: string | null,
  mainSha: string,
): boolean {
  if (!mergeBase) return true
  if (mergeBase === mainSha) return false
  const changed = runCmd(
    [
      'git',
      'diff',
      '--name-only',
      `${mergeBase}..origin/main`,
      '--',
      ...REFRESH_TRIGGER_PATHS,
    ],
    root,
  )
  return changed.length > 0
}

function collectOtherLanePending(
  root: string,
  otherPrs: OpenPrInfo[],
  mainInventory: GuestComponents,
  warnings: string[],
): ComponentUpdate[] {
  const otherLanePending: ComponentUpdate[] = []
  for (const pr of otherPrs) {
    try {
      runCmd(['git', 'fetch', 'origin', pr.headRefName], root)
      const ref = `origin/${pr.headRefName}`
      const otherHeadInv = readInventoryAtRef(root, ref)
      const otherMergeBase = tryRunCmd(
        ['git', 'merge-base', 'origin/main', ref],
        root,
      )
      const otherBaseInv = otherMergeBase
        ? readInventoryAtRef(root, otherMergeBase)
        : mainInventory
      otherLanePending.push(...diffComponents(otherBaseInv, otherHeadInv))
    } catch (err) {
      warnings.push(
        `skipped inspecting other-lane PR #${pr.number} (${pr.headRefName}): ${(err as Error).message}`,
      )
    }
  }
  return otherLanePending
}

function collectRejectedUpdates(
  root: string,
  closedPrs: ClosedPrInfo[],
  mainInventory: GuestComponents,
  warnings: string[],
): RejectedComponentUpdate[] {
  const rejected: RejectedComponentUpdate[] = []
  for (const pr of findClosedUnmergedLanePrs(closedPrs)) {
    let extractedFromGit = false
    const fetched = tryRunCmd(['git', 'fetch', 'origin', pr.headRefName], root)
    if (fetched !== null) {
      try {
        const ref = `origin/${pr.headRefName}`
        const headInv = readInventoryAtRef(root, ref)
        const mergeBase = tryRunCmd(
          ['git', 'merge-base', 'origin/main', ref],
          root,
        )
        const baseInv = mergeBase
          ? readInventoryAtRef(root, mergeBase)
          : mainInventory
        for (const d of diffComponents(baseInv, headInv)) {
          rejected.push({
            id: d.id,
            toVersion: d.toVersion,
            ...(d.toLabel ? { toLabel: d.toLabel } : {}),
            ...(d.sha256 ? { sha256: d.sha256 } : {}),
          })
        }
        extractedFromGit = true
      } catch (err) {
        warnings.push(
          `failed to parse closed lane PR #${pr.number} (${pr.headRefName}); falling back to PR body: ${(err as Error).message}`,
        )
      }
    }
    if (!extractedFromGit) {
      rejected.push(...parseUpdatesFromPrBody(pr.body))
    }
  }
  return rejected
}

export function formatBlockedComment(
  lane: UpdateLane,
  branch: string,
  nonBotCommits: CommitAuthorInfo[],
  updaterBotLogin: string = DEFAULT_UPDATER_BOT_LOGIN,
): string {
  const lines: string[] = [
    BLOCKED_COMMENT_MARKER,
    `The \`${lane}\` guest update lane is **blocked** from regenerating \`${branch}\` because it contains ${nonBotCommits.length} commit(s) not authored and committed by \`${updaterBotLogin}\`:`,
    '',
  ]
  for (const c of nonBotCommits) {
    lines.push(
      `- \`${c.sha.slice(0, 12)}\` ${c.authorName} <${c.authorEmail}>: ${c.subject}`,
    )
  }
  lines.push(
    '',
    'Automated updates for this lane will stay paused until this PR is merged or closed, or the non-updater commits are removed.',
  )
  return lines.join('\n') + '\n'
}

interface IssueComment {
  id: number
  body?: string
}

function upsertBlockedComment(
  root: string,
  prNumber: number,
  body: string,
  warnings: string[],
): boolean {
  try {
    const raw = runCmd(
      [
        'gh',
        'api',
        '--paginate',
        '--slurp',
        `repos/{owner}/{repo}/issues/${prNumber}/comments?per_page=100`,
      ],
      root,
    )
    const parsed = JSON.parse(raw) as IssueComment[] | IssueComment[][]
    const comments: IssueComment[] = Array.isArray(parsed[0])
      ? (parsed as IssueComment[][]).flat()
      : (parsed as IssueComment[])
    const existing = comments.find((c) =>
      c.body?.includes(BLOCKED_COMMENT_MARKER),
    )
    if (existing) {
      if (existing.body?.trim() === body.trim()) return true
      runCmd(
        [
          'gh',
          'api',
          '-X',
          'PATCH',
          `repos/{owner}/{repo}/issues/comments/${existing.id}`,
          '-f',
          `body=${body}`,
        ],
        root,
      )
    } else {
      runCmd(
        [
          'gh',
          'api',
          '-X',
          'POST',
          `repos/{owner}/{repo}/issues/${prNumber}/comments`,
          '-f',
          `body=${body}`,
        ],
        root,
      )
    }
    return true
  } catch (err) {
    warnings.push(
      `failed to post/update blocked comment on PR #${prNumber}: ${(err as Error).message}`,
    )
    return false
  }
}

export function buildSafeSavedCache(
  summary: CheckSummary,
  prResult: SyncPrResult,
): HttpCache {
  const skippedIds = new Set(prResult.skippedDuplicates ?? [])
  if (skippedIds.size === 0) {
    return { ...summary.cache, ...summary.pendingCache }
  }
  const skippedUrls = new Set<string>()
  let allSkippedHaveUrls = true
  for (const u of summary.updates) {
    if (!skippedIds.has(u.id)) continue
    if (u.cacheUrl) {
      skippedUrls.add(u.cacheUrl)
    } else {
      allSkippedHaveUrls = false
    }
  }
  if (!allSkippedHaveUrls) {
    return { ...summary.cache }
  }
  const merged: HttpCache = { ...summary.cache }
  for (const [url, entry] of Object.entries(summary.pendingCache)) {
    if (!skippedUrls.has(url)) {
      merged[url] = entry
    }
  }
  return merged
}

/** A proposal's updates that this lane may carry: none another lane's open
 *  PR covers, none a person rejected (closed unmerged), none at or below
 *  main. The one filter the check job and propose both apply. */
function filterLaneUpdates(
  root: string,
  summary: CheckSummary,
  mainInventory: GuestComponents,
  otherPrs: OpenPrInfo[],
  warnings: string[],
): {
  filtered: ComponentUpdate[]
  skippedDuplicates: string[]
  skippedRejected: string[]
} {
  if (summary.updates.length === 0)
    return { filtered: [], skippedDuplicates: [], skippedRejected: [] }
  const otherLanePending = collectOtherLanePending(
    root,
    otherPrs,
    mainInventory,
    warnings,
  )
  const { kept: notInOtherLane, skipped: dupSkipped } =
    filterUpdatesCoveredByOtherLane(summary.updates, otherLanePending)
  const rejected = collectRejectedUpdates(
    root,
    listClosedPrs(root),
    mainInventory,
    warnings,
  )
  const { kept: notRejected, skipped: rejSkipped } = filterRejectedUpdates(
    notInOtherLane,
    rejected,
  )
  return {
    filtered: filterUpdatesAgainstMain(mainInventory, notRejected),
    skippedDuplicates: dupSkipped.map((u) => u.id),
    skippedRejected: rejSkipped.map((u) => u.id),
  }
}

/** The inventory a lane PR carries: main, with the lane branch's pending
 *  updates and the filtered new ones combined. The check job's plan and
 *  propose both compute it with this. */
export function laneTarget(
  mainInventory: GuestComponents,
  pending: ComponentUpdate[],
  filtered: ComponentUpdate[],
): { combined: ComponentUpdate[]; target: GuestComponents } {
  const combined = combinePendingAndNewUpdates(mainInventory, pending, filtered)
  return { combined, target: applyUpdates(mainInventory, combined) }
}

export interface PrStatePlan {
  hasUpdates: boolean
  needsRefresh: boolean
  /** main's commit the plan was made against, and the inventory propose
   *  will commit there (laneTarget): what the relock job relocks, with the
   *  Bun it pins, and what propose checks it is about to commit. */
  mainSha?: string
  target?: GuestComponents
  skippedDuplicates: string[]
  skippedRejected: string[]
  warnings: string[]
}

/**
 * Read-only preflight used by the `check` job to decide whether `propose`
 * needs to run (either actionable updates remain after cross-lane/rejection/main
 * checks, or this lane's open PR is behind `main` on CHANGELOG.md or
 * guest-agent/components.json and needs a refresh).
 */
export function evaluatePrState(
  root: string,
  summary: CheckSummary,
): PrStatePlan {
  const warnings: string[] = []
  const openPrs = listOpenPrs(root)
  const existing = findLanePr(openPrs, summary.lane)
  const otherPrs = findLanePrs(openPrs, otherLane(summary.lane))

  if (summary.updates.length === 0 && !existing) {
    return {
      hasUpdates: false,
      needsRefresh: false,
      skippedDuplicates: [],
      skippedRejected: [],
      warnings,
    }
  }

  runCmd(['git', 'fetch', 'origin', 'main'], root)
  const mainSha = runCmd(['git', 'rev-parse', 'origin/main'], root)
  const mainInventory = readInventoryAtRef(root, 'origin/main')

  const {
    filtered: filteredUpdates,
    skippedDuplicates,
    skippedRejected,
  } = filterLaneUpdates(root, summary, mainInventory, otherPrs, warnings)

  let needsRefresh = false
  let hasUpdates = filteredUpdates.length > 0
  let pending: ComponentUpdate[] = []

  if (existing) {
    try {
      runCmd(['git', 'fetch', 'origin', existing.headRefName], root)
      const branchRef = `origin/${existing.headRefName}`
      const existingMergeBase = tryRunCmd(
        ['git', 'merge-base', 'origin/main', branchRef],
        root,
      )
      needsRefresh = doesBranchNeedRefresh(root, existingMergeBase, mainSha)
      const branchHeadInventory = readInventoryAtRef(root, branchRef)
      const baseInv = existingMergeBase
        ? readInventoryAtRef(root, existingMergeBase)
        : mainInventory
      pending = diffComponents(baseInv, branchHeadInventory)
      const merged = laneTarget(mainInventory, pending, filteredUpdates).target
      if (
        hasUpdates &&
        !needsRefresh &&
        JSON.stringify(merged) === JSON.stringify(branchHeadInventory)
      ) {
        hasUpdates = false
      }
    } catch (err) {
      warnings.push(
        `failed to inspect existing lane PR #${existing.number} (${existing.headRefName}): ${(err as Error).message}`,
      )
      needsRefresh = true
    }
  }

  return {
    hasUpdates,
    needsRefresh,
    mainSha,
    target: laneTarget(mainInventory, pending, filteredUpdates).target,
    skippedDuplicates,
    skippedRejected,
    warnings,
  }
}

export interface SyncPrOptions {
  updaterBotLogin?: string
  /** Regenerates a tool's bun.lock (default: `bun install --lockfile-only`). */
  relock?: Relock
  /** The Bun doing it (default: the one running this). */
  bunVersion?: string
  /** Where a lockfile may resolve from (default: npm); tests add theirs. */
  registries?: string[]
  /** The check job's plan: propose commits exactly this inventory, or
   *  stops (the lane changed in between; the next run retries). */
  expectTarget?: GuestComponents
}

export interface SyncPrResult {
  action: 'created' | 'updated' | 'noop' | 'blocked'
  branch?: string
  pr?: string
  skippedDuplicates?: string[]
  skippedRejected?: string[]
  warnings?: string[]
  reason?: string
  nonBotCommits?: CommitAuthorInfo[]
  /** blocked: the comment saying so is on the PR. */
  commented?: boolean
}

/**
 * Open, update, or refresh the single open update PR for `lane`.
 * - One owner per component: skips any component touched by the other lane's
 *   open PR at any version so no second PR can appear.
 * - Suppresses component+version already rejected in a closed-unmerged lane PR
 *   until a newer version ships.
 * - Drops any downgrade or equal-version proposal against current `origin/main`.
 * - Regenerates an existing lane branch from current `origin/main` when new
 *   updates arrive OR when `main` changed CHANGELOG.md / guest-agent/components.json
 *   since the merge-base, using `--force-with-lease` ONLY after verifying every
 *   commit on the lane branch belongs to the configured updater bot. Stops,
 *   comments once on the PR (updated in place), and reports otherwise.
 */
export function syncUpdatePr(
  root: string,
  inventoryPath: string,
  summary: CheckSummary,
  options?: SyncPrOptions,
): SyncPrResult {
  const updaterBotLogin =
    options?.updaterBotLogin ??
    process.env.UPDATER_BOT_LOGIN ??
    DEFAULT_UPDATER_BOT_LOGIN
  const warnings: string[] = []

  const openPrs = listOpenPrs(root)
  const existing = findLanePr(openPrs, summary.lane)
  const otherPrs = findLanePrs(openPrs, otherLane(summary.lane))

  if (summary.updates.length === 0 && !existing) {
    return { action: 'noop' }
  }

  runCmd(['git', 'fetch', 'origin', 'main'], root)
  const mainSha = runCmd(['git', 'rev-parse', 'origin/main'], root)
  const mainInventory = readInventoryAtRef(root, 'origin/main')
  const mainChangelog = runCmdRaw(
    ['git', 'show', 'origin/main:CHANGELOG.md'],
    root,
  )
  const pkgVersion = (
    JSON.parse(runCmd(['git', 'show', 'origin/main:package.json'], root)) as {
      version: string
    }
  ).version

  const filteredLane = filterLaneUpdates(
    root,
    summary,
    mainInventory,
    otherPrs,
    warnings,
  )
  const filteredUpdates = filteredLane.filtered
  const skippedDuplicates = filteredLane.skippedDuplicates.length
    ? filteredLane.skippedDuplicates
    : undefined
  const skippedRejected = filteredLane.skippedRejected.length
    ? filteredLane.skippedRejected
    : undefined

  const extraFields = () => ({
    ...(skippedDuplicates ? { skippedDuplicates } : {}),
    ...(skippedRejected ? { skippedRejected } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  })

  if (!existing && filteredUpdates.length === 0) {
    return {
      action: 'noop',
      ...extraFields(),
    }
  }

  let branch: string
  let oldBranchSha: string | undefined
  let branchHeadInventory: GuestComponents | undefined
  let existingMergeBase: string | null = null
  let branchNeedsRefresh = false
  let pendingUpdates: ComponentUpdate[] = []

  if (existing) {
    branch = existing.headRefName
    runCmd(['git', 'fetch', 'origin', branch], root)
    const branchRef = `origin/${branch}`
    oldBranchSha = runCmd(['git', 'rev-parse', branchRef], root)
    existingMergeBase = tryRunCmd(
      ['git', 'merge-base', 'origin/main', branchRef],
      root,
    )
    branchNeedsRefresh = doesBranchNeedRefresh(root, existingMergeBase, mainSha)

    if (filteredUpdates.length === 0 && !branchNeedsRefresh) {
      return {
        action: 'noop',
        branch,
        ...extraFields(),
      }
    }

    // Never force-push a branch with commits not created by our updater bot:
    // comment once (updated in place), stop, and report.
    const nonBotCommits = findNonBotCommits(
      root,
      'origin/main',
      branchRef,
      updaterBotLogin,
    )
    if (nonBotCommits.length > 0) {
      const first = nonBotCommits[0]!
      const commentBody = formatBlockedComment(
        summary.lane,
        branch,
        nonBotCommits,
        updaterBotLogin,
      )
      const commented = upsertBlockedComment(
        root,
        existing.number,
        commentBody,
        warnings,
      )
      return {
        action: 'blocked',
        commented,
        branch,
        pr: `#${existing.number}`,
        ...extraFields(),
        nonBotCommits,
        reason: `refusing to regenerate ${branch} (PR #${existing.number}): found ${nonBotCommits.length} non-updater commit(s) (expected ${updaterBotLogin}; e.g. ${first.sha.slice(0, 12)} by ${first.authorName} <${first.authorEmail}>)`,
      }
    }

    branchHeadInventory = readInventoryAtRef(root, branchRef)
    const baseInv = existingMergeBase
      ? readInventoryAtRef(root, existingMergeBase)
      : mainInventory
    pendingUpdates = diffComponents(baseInv, branchHeadInventory)
  } else {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-')
    branch = `${laneBranchPrefix(summary.lane)}${stamp}`
  }

  const { combined: combinedUpdates, target } = laneTarget(
    mainInventory,
    pendingUpdates,
    filteredUpdates,
  )
  if (
    options?.expectTarget &&
    JSON.stringify(options.expectTarget) !== JSON.stringify(target)
  ) {
    throw new UpstreamError(
      'the lane is not what the check job planned (main, its PR or another lane changed in between); nothing was committed, the next run retries',
    )
  }
  // A tool's new version comes with a lockfile made for it from main's
  // package.json; its packages go in the inventory.
  const {
    inventory: merged,
    files: toolFiles,
    changes: lockChanges,
  } = relockTools(
    root,
    mainInventory,
    target,
    (path) => runCmdRaw(['git', 'show', `origin/main:${path}`], root),
    options?.relock,
    options?.bunVersion,
    options?.registries,
  )
  const cumulative = diffComponents(mainInventory, merged)
  if (cumulative.length === 0) {
    return {
      action: 'noop',
      branch,
      ...extraFields(),
    }
  }

  // If the branch needs no refresh and already carries the exact same
  // inventory, skip creating a duplicate commit/push.
  if (
    existing &&
    branchHeadInventory &&
    !branchNeedsRefresh &&
    JSON.stringify(merged) === JSON.stringify(branchHeadInventory)
  ) {
    return {
      action: 'noop',
      branch,
      ...extraFields(),
    }
  }

  // Regenerate from current origin/main (avoids CHANGELOG.md merge conflicts).
  runCmd(['git', 'checkout', '-B', branch, 'origin/main'], root)
  writeFileSync(inventoryPath, JSON.stringify(merged, null, 2) + '\n')

  const allUpdatedIds = cumulative.map((u) => u.id)
  const changelogPath = join(root, 'CHANGELOG.md')
  const updatedChangelog = updateChangelog(
    mainChangelog,
    pkgVersion,
    cumulative,
  )
  writeFileSync(changelogPath, updatedChangelog)

  const title = formatPrTitle(allUpdatedIds)
  const newlyAddedUpdates =
    existing && branchHeadInventory
      ? filteredUpdates.filter((u) => {
          const prev = branchHeadInventory!.components.find(
            (c) => c.id === u.id,
          )
          if (!prev) return true
          return (
            prev.version !== u.toVersion ||
            JSON.stringify(prev.sha256 ?? null) !==
              JSON.stringify(u.sha256 ?? prev.sha256 ?? null)
          )
        })
      : combinedUpdates

  const body = existing
    ? newlyAddedUpdates.length > 0
      ? mergePrBody(
          existing.body ?? '',
          formatPrBody(
            summary.lane,
            newlyAddedUpdates,
            summary.errors,
            lockChanges,
          ),
        )
      : existing.body?.trim()
        ? existing.body
        : formatPrBody(summary.lane, cumulative, summary.errors, lockChanges)
    : formatPrBody(summary.lane, combinedUpdates, summary.errors, lockChanges)

  for (const f of toolFiles) {
    mkdirSync(join(root, f.dir), { recursive: true })
    writeFileSync(join(root, f.dir, 'package.json'), f.packageJson)
    writeFileSync(join(root, f.dir, 'bun.lock'), f.lock)
  }
  runCmd(
    [
      'git',
      'add',
      'guest-agent/components.json',
      'CHANGELOG.md',
      ...toolFiles.flatMap((f) => [
        `${f.dir}/package.json`,
        `${f.dir}/bun.lock`,
      ]),
    ],
    root,
  )
  runCmd(['git', 'commit', '-m', title], root)
  if (existing && oldBranchSha) {
    runCmd(
      [
        'git',
        'push',
        `--force-with-lease=refs/heads/${branch}:${oldBranchSha}`,
        'origin',
        branch,
      ],
      root,
    )
  } else {
    runCmd(['git', 'push', '-u', 'origin', branch], root)
  }

  if (existing) {
    runCmd(
      [
        'gh',
        'pr',
        'edit',
        String(existing.number),
        '--title',
        title,
        '--body',
        body,
      ],
      root,
    )
    return {
      action: 'updated',
      branch,
      pr: `#${existing.number}`,
      ...extraFields(),
    }
  }
  const url = runCmd(
    [
      'gh',
      'pr',
      'create',
      '--base',
      'main',
      '--head',
      branch,
      '--title',
      title,
      '--body',
      body,
    ],
    root,
  )
  return {
    action: 'created',
    branch,
    pr: url,
    ...extraFields(),
  }
}

function loadCache(path?: string): HttpCache {
  if (!path || !existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as HttpCache
  } catch {
    return {}
  }
}

export function saveCache(path: string | undefined, cache: HttpCache): void {
  if (!path) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(cache, null, 2) + '\n')
}

function writeStepSummary(markdown: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (!file) return
  appendFileSync(file, markdown)
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const arg = (name: string) => {
    const i = argv.indexOf(name)
    return i < 0 ? undefined : argv[i + 1]
  }
  const has = (name: string) => argv.includes(name)
  /** `--registry <url>` (repeatable): another registry a lockfile may resolve
   *  from; tests name their stand-in. The workflows never pass it. */
  const registryArgs = () =>
    argv.flatMap((a, i) =>
      a === '--registry' && argv[i + 1] ? [argv[i + 1]!] : [],
    )

  const inventoryPath = resolve(arg('--inventory') ?? DEFAULT_INVENTORY_PATH)
  const cachePath = arg('--cache') ? resolve(arg('--cache')!) : undefined
  const applyProposalPath = arg('--apply-proposal')
  const updaterBotLogin =
    arg('--updater-bot') ??
    process.env.UPDATER_BOT_LOGIN ??
    DEFAULT_UPDATER_BOT_LOGIN

  const prepareLocksPath = arg('--prepare-locks')
  if (prepareLocksPath) {
    // The relock job, on main's Bun with no token: the plan's target
    // inventory (the check job's) says which tools move and which Bun to
    // relock them with; that Bun runs only in a container (containerRelock).
    // `--sandbox none` relocks with the Bun running this instead: tests only.
    const root = resolve(import.meta.dir, '..')
    const plan = JSON.parse(
      readFileSync(resolve(prepareLocksPath), 'utf8'),
    ) as PrStatePlan
    const out = arg('--out')
    if (!out || !plan.target || !plan.mainSha) {
      console.error(
        'usage: check-updates.ts --prepare-locks <plan.json with target and mainSha> --out <path> [--sandbox docker|none]',
      )
      process.exit(1)
    }
    const target = guestComponentsSchema.parse(plan.target)
    const main = readInventoryAtRef(root, plan.mainSha)
    const sandbox = arg('--sandbox') ?? 'docker'
    let relock: Relock
    if (sandbox === 'none') relock = bunRelock
    else if (sandbox === 'docker') {
      // The pinned Bun is fetched (sha256-checked) only when a tool or the
      // Bun moves: a run that relocks nothing downloads nothing.
      let inner: Relock | undefined
      relock = (dir) => {
        if (!inner) throw new Error('the pinned Bun was not fetched')
        inner(dir)
      }
      const bunDir = join(root, '.tmp', 'relock-bun')
      const path = await fetchPinnedBunIfNeeded(main, target, bunDir)
      if (path) inner = containerRelock(path, relockImage(main))
    } else {
      console.error(`--sandbox ${sandbox}: docker or none`)
      process.exit(1)
    }
    const prepared = prepareLocks(
      root,
      main,
      target,
      (path) => runCmdRaw(['git', 'show', `${plan.mainSha}:${path}`], root),
      relock,
      [...NPM_REGISTRIES, ...registryArgs()],
    )
    mkdirSync(dirname(resolve(out)), { recursive: true })
    writeFileSync(resolve(out), JSON.stringify(prepared, null, 2) + '\n')
    console.log(
      `relocked with Bun ${prepared.bun}: ${Object.keys(prepared.locks).length} lockfile(s)`,
    )
    process.exit(0)
  }

  if (applyProposalPath) {
    const proposal = parseCheckSummary(
      JSON.parse(readFileSync(resolve(applyProposalPath), 'utf8')),
    )
    // With --locks (the workflows), no Bun is run here: the lockfiles come
    // from the relock job. Without it (local use), the Bun running this.
    // With --plan, propose commits exactly the check job's target or stops.
    const locksPath = arg('--locks')
    const prepared = locksPath
      ? preparedLocksSchema.parse(
          JSON.parse(readFileSync(resolve(locksPath), 'utf8')),
        )
      : undefined
    const planPath = arg('--plan')
    const plan = planPath
      ? (JSON.parse(readFileSync(resolve(planPath), 'utf8')) as PrStatePlan)
      : undefined
    const prResult = syncUpdatePr(
      resolve(import.meta.dir, '..'),
      inventoryPath,
      proposal,
      {
        updaterBotLogin,
        ...(prepared
          ? { relock: preparedRelock(prepared), bunVersion: prepared.bun }
          : {}),
        ...(plan?.target
          ? { expectTarget: guestComponentsSchema.parse(plan.target) }
          : {}),
      },
    )
    // Store ETags for updated components ONLY after push + PR succeeded, NEVER on a failed/blocked run,
    // and NEVER for updates skipped as cross-lane duplicates.
    if (proposal.errors.length === 0 && prResult.action !== 'blocked') {
      saveCache(cachePath, buildSafeSavedCache(proposal, prResult))
    }
    writeStepSummary(formatStepSummary(proposal, prResult))
    if (has('--json')) {
      console.log(JSON.stringify({ ...proposal, prResult }, null, 2))
    } else {
      console.log(
        `pr: ${prResult.action}${prResult.pr ? ` ${prResult.pr}` : ''}`,
      )
      if (prResult.reason) {
        console.error(`  ${prResult.reason}`)
      }
      for (const w of prResult.warnings ?? []) {
        console.error(`  warning: ${w}`)
      }
    }
    process.exit(proposeExitCode(prResult))
  }

  const lane = arg('--lane')
  if (lane !== 'hourly' && lane !== 'daily') {
    console.error(
      'usage: check-updates.ts --lane hourly|daily [--inventory <path>] [--cache <path>] [--write-proposal <path>] [--check-pr-state <path>] [--save-cache-if-noop] [--write] [--open-pr] [--updater-bot <login>] [--json] | --prepare-locks <plan.json> --out <path> [--sandbox docker|none] | --apply-proposal <path> [--locks <path>] [--plan <path>] [--cache <path>] [--updater-bot <login>]',
    )
    process.exit(1)
  }

  const inventory = loadGuestComponents(inventoryPath)
  const cache = loadCache(cachePath)

  const summary = await checkUpdates({
    lane,
    inventory,
    cache,
    githubToken: process.env.GITHUB_TOKEN,
  })

  const writeProposalPath = arg('--write-proposal')
  if (writeProposalPath) {
    const outPath = resolve(writeProposalPath)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n')
  }

  let prPlan: PrStatePlan | undefined
  const checkPrStatePath = arg('--check-pr-state')
  if (checkPrStatePath) {
    try {
      prPlan = evaluatePrState(resolve(import.meta.dir, '..'), summary)
    } catch (err) {
      prPlan = {
        hasUpdates: summary.updates.length > 0,
        needsRefresh: false,
        skippedDuplicates: [],
        skippedRejected: [],
        warnings: [
          `PR state preflight failed (falling back to raw update count): ${(err as Error).message}`,
        ],
      }
    }
    const planOutPath = resolve(checkPrStatePath)
    mkdirSync(dirname(planOutPath), { recursive: true })
    writeFileSync(planOutPath, JSON.stringify(prPlan, null, 2) + '\n')
  }

  if (has('--write') && summary.updates.length > 0 && !has('--open-pr')) {
    const root = resolve(import.meta.dir, '..')
    const { inventory: next, files } = relockTools(
      root,
      inventory,
      applyUpdates(inventory, summary.updates),
      (path) => readFileSync(join(root, path), 'utf8'),
    )
    for (const f of files) {
      writeFileSync(join(root, f.dir, 'package.json'), f.packageJson)
      writeFileSync(join(root, f.dir, 'bun.lock'), f.lock)
    }
    writeFileSync(inventoryPath, JSON.stringify(next, null, 2) + '\n')
  }

  let prResult: SyncPrResult | undefined
  if (has('--open-pr')) {
    prResult = syncUpdatePr(
      resolve(import.meta.dir, '..'),
      inventoryPath,
      summary,
      { updaterBotLogin },
    )
    if (summary.errors.length === 0 && prResult.action !== 'blocked') {
      saveCache(cachePath, buildSafeSavedCache(summary, prResult))
    }
  } else if (
    has('--save-cache-if-noop') &&
    summary.errors.length === 0 &&
    (prPlan
      ? !prPlan.hasUpdates && !prPlan.needsRefresh
      : summary.updates.length === 0)
  ) {
    saveCache(cachePath, summary.cache)
  }

  writeStepSummary(formatStepSummary(summary, prResult, prPlan))

  if (has('--json')) {
    console.log(JSON.stringify({ ...summary, prResult, prPlan }, null, 2))
  } else {
    console.log(
      `lane=${summary.lane} checked=${summary.checked.length} updates=${summary.updates.length} errors=${summary.errors.length}`,
    )
    for (const u of summary.updates) {
      console.log(
        `  update ${u.id}: ${updateFromText(u)} -> ${updateToText(u)} (${u.digestSource})`,
      )
    }
    for (const err of summary.errors) {
      console.error(`  error ${err.id} (${err.kind}): ${err.reason}`)
    }
    if (prPlan) {
      console.log(
        `  plan: hasUpdates=${prPlan.hasUpdates} needsRefresh=${prPlan.needsRefresh}`,
      )
      for (const w of prPlan.warnings) {
        console.error(`  warning: ${w}`)
      }
    }
    if (prResult) {
      console.log(
        `  pr: ${prResult.action}${prResult.pr ? ` ${prResult.pr}` : ''}`,
      )
      if (prResult.reason) {
        console.error(`  ${prResult.reason}`)
      }
      for (const w of prResult.warnings ?? []) {
        console.error(`  warning: ${w}`)
      }
    }
  }

  if (
    summary.errors.length > 0 ||
    (prResult !== undefined && proposeExitCode(prResult) !== 0)
  ) {
    process.exit(1)
  }
}
