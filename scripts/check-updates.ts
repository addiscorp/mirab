// Detect-and-propose upstream update checker for mirab's guest image
// (guest-agent/components.json, APS 29 §4 & §6).
//
//   bun scripts/check-updates.ts --lane hourly|daily [--inventory <path>]
//                                [--cache <path>] [--write] [--open-pr] [--json]
//
// Reads each component's upstream source with conditional requests
// (ETag / If-Modified-Since), at most one check request per source per run,
// identifying itself as `mirab-updater (+https://github.com/addiscorp/mirab)`.
// Never publishes or merges; at most opens or updates ONE PR per lane.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  DEFAULT_INVENTORY_PATH,
  guestComponentsSchema,
  loadGuestComponents,
  type GuestComponent,
  type GuestComponents,
  type UpdateLane,
} from './guest-components'

export const USER_AGENT = 'mirab-updater (+https://github.com/addiscorp/mirab)'

export interface HttpCacheEntry {
  etag?: string
  lastModified?: string
}
export type HttpCache = Record<string, HttpCacheEntry>

export interface ComponentUpdate {
  id: string
  name: string
  fromVersion: string
  toVersion: string
  sha256?: Record<string, string>
  indexSnapshot?: {
    date: string
    sha256: Record<string, string>
  }
  digestSource: 'upstream' | 'downloaded'
  digestNotes: string[]
}

export interface ComponentError {
  id: string
  name: string
  kind: 'upstream-error' | 'digest-mismatch'
  reason: string
}

export interface CheckSummary {
  lane: UpdateLane
  checked: string[]
  upToDate: string[]
  skippedLocal: string[]
  updates: ComponentUpdate[]
  errors: ComponentError[]
  cache: HttpCache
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
}

const HEX64 = /^[0-9a-f]{64}$/i

/** Compare dotted numeric versions (e.g. 2.1.310 vs 2.1.334, 6.12.99 vs 6.12.112). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((s) => (/^\d+$/.test(s) ? Number(s) : s))
  const pb = b.split(/[.-]/).map((s) => (/^\d+$/.test(s) ? Number(s) : s))
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va === vb) continue
    if (typeof va === 'number' && typeof vb === 'number') {
      return va < vb ? -1 : 1
    }
    return String(va) < String(vb) ? -1 : 1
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

/** Parse an APT InRelease / Release file for Date and SHA256 entries. */
export function parseAptInRelease(text: string): {
  date: string
  sha256: Map<string, string>
} {
  let dateRaw: string | undefined
  let inSha256 = false
  const sha256 = new Map<string, string>()

  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!inSha256) {
      const dm = /^Date:\s*(.+)$/.exec(line)
      if (dm) dateRaw = dm[1]!.trim()
      if (line === 'SHA256:') inSha256 = true
      continue
    }
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      inSha256 = false
      continue
    }
    const m = /^\s+([0-9a-f]{64})\s+\d+\s+(.+)$/i.exec(line)
    if (m) sha256.set(m[2]!.trim(), m[1]!.toLowerCase())
  }
  if (!dateRaw) {
    throw new UpstreamError('APT InRelease is missing Date header')
  }
  const parsedDate = new Date(dateRaw)
  if (Number.isNaN(parsedDate.getTime())) {
    throw new UpstreamError(`APT InRelease has unparseable Date: ${dateRaw}`)
  }
  return {
    date: parsedDate.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sha256,
  }
}

function isGitHubApiUrl(url: string, configuredBase?: string): boolean {
  if (configuredBase && url.startsWith(configuredBase)) return true
  try {
    const host = new URL(url).hostname
    return host === 'api.github.com'
  } catch {
    return false
  }
}

interface ConditionalResponse {
  notModified: boolean
  response?: Response
}

async function conditionalGet(
  url: string,
  cache: HttpCache,
  seenCheckUrls: Set<string>,
  fetchImpl: typeof fetch,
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
    res = await fetchImpl(url, { headers })
  } catch (e) {
    throw new UpstreamError(`request to ${url} failed: ${(e as Error).message}`)
  }
  if (res.status === 304) return { notModified: true }
  if (!res.ok) {
    throw new UpstreamError(`GET ${url} returned HTTP ${res.status}`)
  }
  const etag = res.headers.get('etag') ?? undefined
  const lastModified = res.headers.get('last-modified') ?? undefined
  if (etag || lastModified) {
    cache[url] = {
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    }
  }
  return { notModified: false, response: res }
}

async function plainGet(
  url: string,
  fetchImpl: typeof fetch,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  let res: Response
  try {
    res = await fetchImpl(url, {
      headers: {
        'User-Agent': USER_AGENT,
        ...extraHeaders,
      },
    })
  } catch (e) {
    throw new UpstreamError(`request to ${url} failed: ${(e as Error).message}`)
  }
  if (!res.ok) {
    throw new UpstreamError(`GET ${url} returned HTTP ${res.status}`)
  }
  return res
}

async function downloadAndHash(
  url: string,
  fetchImpl: typeof fetch,
  extraHeaders: Record<string, string> = {},
): Promise<{ sha256: string; sha512Base64: string; sha1: string }> {
  const res = await plainGet(url, fetchImpl, extraHeaders)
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
  assets?: GitHubAsset[]
}

async function checkGitHubRelease(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  githubToken?: string,
  verifyDownloads?: boolean,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'github-release') return null
  const base = (c.upstream.apiBaseUrl ?? 'https://api.github.com').replace(
    /\/$/,
    '',
  )
  const url = `${base}/repos/${c.upstream.repo}/releases/latest`
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (githubToken && isGitHubApiUrl(url, c.upstream.apiBaseUrl)) {
    headers.Authorization = `Bearer ${githubToken}`
  }

  const cond = await conditionalGet(url, cache, seen, fetchImpl, headers)
  if (cond.notModified || !cond.response) return null

  const release = (await cond.response.json()) as GitHubRelease
  if (!release.tag_name) {
    throw new UpstreamError(`GitHub release at ${url} is missing tag_name`)
  }
  const prefix = c.upstream.tagPrefix ?? ''
  const latest =
    prefix && release.tag_name.startsWith(prefix)
      ? release.tag_name.slice(prefix.length)
      : release.tag_name.replace(/^v/, '')

  if (compareVersions(latest, c.version) <= 0) return null

  const assets = release.assets ?? []
  const upstream = c.upstream
  let sumFileMap: Map<string, string> | undefined
  if (upstream.checksumAsset) {
    const sumAsset = assets.find((a) => a.name === upstream.checksumAsset)
    if (sumAsset) {
      const sumRes = await plainGet(sumAsset.browser_download_url, fetchImpl)
      sumFileMap = parseSha256Sums(await sumRes.text())
    }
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
      )
      nextSha[arch] = hashed.sha256
      digestSource = 'downloaded'
      notes.push(
        `${arch}: downloaded ${assetName} and hashed locally (upstream published no digest)`,
      )
    }
  }

  return {
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: latest,
    sha256: nextSha,
    digestSource,
    digestNotes: notes,
  }
}

async function checkClaudeManifest(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  verifyDownloads?: boolean,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'claude-manifest') return null
  const base = c.upstream.baseUrl.replace(/\/$/, '')
  const latestUrl = `${base}/latest`
  const cond = await conditionalGet(latestUrl, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

  const latest = (await cond.response.text()).trim()
  if (!/^\d+\.\d+\.\d+/.test(latest)) {
    throw new UpstreamError(`unexpected version '${latest}' from ${latestUrl}`)
  }
  if (compareVersions(latest, c.version) <= 0) return null

  const manifestUrl = `${base}/${latest}/manifest.json`
  const mRes = await plainGet(manifestUrl, fetchImpl)
  const manifest = (await mRes.json()) as {
    version?: string
    platforms?: Record<string, { binary?: string; checksum?: string }>
  }
  if (manifest.version && manifest.version !== latest) {
    throw new DigestMismatchError(
      `${c.id}: manifest at ${manifestUrl} declares version '${manifest.version}', expected '${latest}'`,
    )
  }

  const nextSha: Record<string, string> = {}
  const notes: string[] = []
  let digestSource: 'upstream' | 'downloaded' = 'upstream'

  for (const [arch, platformKey] of Object.entries(c.upstream.platforms)) {
    const entry = manifest.platforms?.[platformKey]
    if (!entry) {
      throw new UpstreamError(
        `${c.id}: manifest ${manifestUrl} is missing platform ${platformKey}`,
      )
    }
    if (entry.checksum) {
      if (!HEX64.test(entry.checksum)) {
        throw new DigestMismatchError(
          `${c.id} (${platformKey}): malformed checksum '${entry.checksum}'`,
        )
      }
      const published = entry.checksum.toLowerCase()
      if (verifyDownloads) {
        const binUrl = `${base}/${latest}/${platformKey}/${entry.binary ?? 'claude'}`
        const hashed = await downloadAndHash(binUrl, fetchImpl)
        if (hashed.sha256 !== published) {
          throw new DigestMismatchError(
            `${c.id} (${platformKey}): downloaded sha256 ${hashed.sha256} does not match manifest ${published}`,
          )
        }
      }
      nextSha[arch] = published
    } else {
      const binUrl = `${base}/${latest}/${platformKey}/${entry.binary ?? 'claude'}`
      const hashed = await downloadAndHash(binUrl, fetchImpl)
      nextSha[arch] = hashed.sha256
      digestSource = 'downloaded'
      notes.push(
        `${arch}: downloaded ${platformKey} binary and hashed locally (manifest had no checksum)`,
      )
    }
  }

  return {
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: latest,
    sha256: nextSha,
    digestSource,
    digestNotes: notes,
  }
}

async function checkNodeDist(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'nodejs-dist') return null
  const cond = await conditionalGet(c.upstream.url, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

  const releases = (await cond.response.json()) as { version?: string }[]
  if (!Array.isArray(releases)) {
    throw new UpstreamError(`expected array from ${c.upstream.url}`)
  }
  const prefix = `v${c.upstream.major}.`
  let latest: string | undefined
  for (const r of releases) {
    if (!r.version?.startsWith(prefix)) continue
    const v = r.version.slice(1)
    if (!latest || compareVersions(v, latest) > 0) latest = v
  }
  if (!latest || compareVersions(latest, c.version) <= 0) return null

  const sumUrl = c.upstream.checksumUrlTemplate.replaceAll('{version}', latest)
  const sums = parseSha256Sums(await (await plainGet(sumUrl, fetchImpl)).text())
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
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: latest,
    sha256: nextSha,
    digestSource: 'upstream',
    digestNotes: [],
  }
}

async function checkKernelOrg(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'kernel-org') return null
  const cond = await conditionalGet(c.upstream.url, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

  const data = (await cond.response.json()) as {
    releases?: { version?: string }[]
  }
  if (!Array.isArray(data.releases)) {
    throw new UpstreamError(`expected releases array from ${c.upstream.url}`)
  }
  const prefix = `${c.upstream.series}.`
  let latest: string | undefined
  for (const r of data.releases) {
    if (!r.version?.startsWith(prefix)) continue
    if (!latest || compareVersions(r.version, latest) > 0) latest = r.version
  }
  if (!latest || compareVersions(latest, c.version) <= 0) return null

  const sums = parseSha256Sums(
    await (await plainGet(c.upstream.checksumUrl, fetchImpl)).text(),
  )
  const assetName = c.upstream.assetTemplate.replaceAll('{version}', latest)
  const digest = sums.get(assetName)
  if (!digest) {
    throw new UpstreamError(
      `${c.upstream.checksumUrl} is missing checksum for ${assetName}`,
    )
  }
  return {
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: latest,
    sha256: { source: digest },
    digestSource: 'upstream',
    digestNotes: [],
  }
}

async function checkNpm(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'npm') return null
  const base = (c.upstream.registryUrl ?? 'https://registry.npmjs.org').replace(
    /\/$/,
    '',
  )
  const url = `${base}/${encodeURIComponent(c.upstream.package)}/latest`
  const cond = await conditionalGet(url, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

  const pkg = (await cond.response.json()) as {
    version?: string
    dist?: { tarball?: string; integrity?: string; shasum?: string }
  }
  if (!pkg.version) {
    throw new UpstreamError(`npm response at ${url} is missing version`)
  }
  if (compareVersions(pkg.version, c.version) <= 0) return null
  if (!pkg.dist?.tarball) {
    throw new UpstreamError(
      `npm ${c.upstream.package}@${pkg.version} is missing dist.tarball`,
    )
  }

  const hashed = await downloadAndHash(pkg.dist.tarball, fetchImpl)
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
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: pkg.version,
    sha256: { tarball: hashed.sha256 },
    digestSource: 'downloaded',
    digestNotes: [
      `tarball: downloaded from npm and computed sha256 locally${pkg.dist.integrity || pkg.dist.shasum ? ' (verified against npm dist integrity/shasum)' : ' (upstream published no digest)'}`,
    ],
  }
}

async function checkPypi(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
  verifyDownloads?: boolean,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'pypi') return null
  const base = (c.upstream.baseUrl ?? 'https://pypi.org').replace(/\/$/, '')
  const url = `${base}/pypi/${encodeURIComponent(c.upstream.package)}/json`
  const cond = await conditionalGet(url, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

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
  if (compareVersions(latest, c.version) <= 0) return null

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
      const hashed = await downloadAndHash(file.url, fetchImpl)
      if (hashed.sha256 !== digest) {
        throw new DigestMismatchError(
          `${c.id} (${file.filename}): downloaded sha256 ${hashed.sha256} does not match PyPI digest ${digest}`,
        )
      }
    }
  } else if (file.url) {
    const hashed = await downloadAndHash(file.url, fetchImpl)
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
    id: c.id,
    name: c.name,
    fromVersion: c.version,
    toVersion: latest,
    sha256: { source: digest },
    digestSource,
    digestNotes: notes,
  }
}

async function checkAptIndex(
  c: GuestComponent,
  cache: HttpCache,
  seen: Set<string>,
  fetchImpl: typeof fetch,
): Promise<ComponentUpdate | null> {
  if (c.upstream.type !== 'apt-index') return null
  const cond = await conditionalGet(c.upstream.url, cache, seen, fetchImpl)
  if (cond.notModified || !cond.response) return null

  const parsed = parseAptInRelease(await cond.response.text())
  const nextSha: Record<string, string> = {}
  for (const [arch, entryPath] of Object.entries(c.upstream.entries)) {
    const digest = parsed.sha256.get(entryPath)
    if (!digest) {
      throw new UpstreamError(
        `APT InRelease at ${c.upstream.url} is missing SHA256 for ${entryPath}`,
      )
    }
    nextSha[arch] = digest
  }

  const prev = c.indexSnapshot
  const changed =
    !prev ||
    Object.entries(nextSha).some(([arch, h]) => prev.sha256[arch] !== h)
  if (!changed) return null
  if (prev && new Date(parsed.date) <= new Date(prev.date)) return null

  return {
    id: c.id,
    name: c.name,
    fromVersion: prev ? `${c.version} (${prev.date})` : c.version,
    toVersion: `${c.version} (${parsed.date})`,
    indexSnapshot: {
      date: parsed.date,
      sha256: nextSha,
    },
    digestSource: 'upstream',
    digestNotes: [],
  }
}

/** Check all components belonging to `options.lane` against their upstream sources. */
export async function checkUpdates(
  options: CheckOptions,
): Promise<CheckSummary> {
  const fetchImpl = options.fetchImpl ?? fetch
  const cache: HttpCache = structuredClone(options.cache ?? {})
  const seenCheckUrls = new Set<string>()
  const checked: string[] = []
  const upToDate: string[] = []
  const skippedLocal: string[] = []
  const updates: ComponentUpdate[] = []
  const errors: ComponentError[] = []

  const targets = options.inventory.components.filter(
    (c) => c.lane === options.lane,
  )

  for (const c of targets) {
    if (c.upstream.type === 'local') {
      skippedLocal.push(c.id)
      continue
    }
    checked.push(c.id)
    try {
      let update: ComponentUpdate | null = null
      switch (c.upstream.type) {
        case 'github-release':
          update = await checkGitHubRelease(
            c,
            cache,
            seenCheckUrls,
            fetchImpl,
            options.githubToken,
            options.verifyDownloads,
          )
          break
        case 'claude-manifest':
          update = await checkClaudeManifest(
            c,
            cache,
            seenCheckUrls,
            fetchImpl,
            options.verifyDownloads,
          )
          break
        case 'nodejs-dist':
          update = await checkNodeDist(c, cache, seenCheckUrls, fetchImpl)
          break
        case 'kernel-org':
          update = await checkKernelOrg(c, cache, seenCheckUrls, fetchImpl)
          break
        case 'npm':
          update = await checkNpm(c, cache, seenCheckUrls, fetchImpl)
          break
        case 'pypi':
          update = await checkPypi(
            c,
            cache,
            seenCheckUrls,
            fetchImpl,
            options.verifyDownloads,
          )
          break
        case 'apt-index':
          update = await checkAptIndex(c, cache, seenCheckUrls, fetchImpl)
          break
      }
      if (update) updates.push(update)
      else upToDate.push(c.id)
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
    cache,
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
      if (u.indexSnapshot) {
        return { ...c, indexSnapshot: u.indexSnapshot }
      }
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

export function formatPrBody(
  lane: UpdateLane,
  updates: ComponentUpdate[],
  errors: ComponentError[],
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
        : 'downloaded & hashed locally'
    lines.push(
      `| ${u.name} (\`${u.id}\`) | \`${u.fromVersion}\` | \`${u.toVersion}\` | ${source} |`,
    )
  }

  const downloadedNotes = updates.flatMap((u) =>
    u.digestNotes.map((n) => `- **${u.id}**: ${n}`),
  )
  if (downloadedNotes.length > 0) {
    lines.push('', '### Locally hashed digests', '', ...downloadedNotes)
  }

  if (errors.length > 0) {
    lines.push('', '## Skipped sources (errors)', '')
    for (const err of errors) {
      lines.push(`- **${err.id}** (${err.kind}): ${err.reason}`)
    }
  }

  lines.push('', 'Refs addiscorp/aps#29')
  return lines.join('\n') + '\n'
}

export interface OpenPrInfo {
  number: number
  title: string
  headRefName: string
}

export function findLanePr(
  openPrs: OpenPrInfo[],
  lane: UpdateLane,
): OpenPrInfo | undefined {
  const prefix = laneBranchPrefix(lane)
  return openPrs.find((pr) => pr.headRefName.startsWith(prefix))
}

function runCmd(argv: string[], cwd: string): string {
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
  return r.stdout.trim()
}

function diffUpdatedIds(
  baseInventory: GuestComponents,
  headInventory: GuestComponents,
): string[] {
  const baseById = new Map(baseInventory.components.map((c) => [c.id, c]))
  const changed: string[] = []
  for (const c of headInventory.components) {
    const b = baseById.get(c.id)
    if (!b) continue
    if (
      b.version !== c.version ||
      JSON.stringify(b.sha256 ?? null) !== JSON.stringify(c.sha256 ?? null) ||
      JSON.stringify(b.indexSnapshot ?? null) !==
        JSON.stringify(c.indexSnapshot ?? null)
    ) {
      changed.push(c.id)
    }
  }
  return changed
}

/** Open or add to the single open update PR for `lane` (never force-pushes). */
function syncUpdatePr(
  root: string,
  inventoryPath: string,
  summary: CheckSummary,
): { action: 'created' | 'updated' | 'noop'; branch?: string; pr?: string } {
  if (summary.updates.length === 0) return { action: 'noop' }

  const openPrs = JSON.parse(
    runCmd(
      [
        'gh',
        'pr',
        'list',
        '--state',
        'open',
        '--json',
        'number,title,headRefName',
      ],
      root,
    ),
  ) as OpenPrInfo[]
  const existing = findLanePr(openPrs, summary.lane)

  runCmd(['git', 'fetch', 'origin', 'main'], root)
  const mainInventory = guestComponentsSchema.parse(
    JSON.parse(
      runCmd(['git', 'show', 'origin/main:guest-agent/components.json'], root),
    ),
  )

  let branch: string
  if (existing) {
    branch = existing.headRefName
    runCmd(['git', 'fetch', 'origin', branch], root)
    runCmd(['git', 'checkout', '-B', branch, `origin/${branch}`], root)
    // Merge origin/main rather than rebasing (never force-push).
    runCmd(['git', 'merge', '--no-edit', 'origin/main'], root)
  } else {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\..+$/, '')
      .replace('T', '-')
    branch = `${laneBranchPrefix(summary.lane)}${stamp}`
    runCmd(['git', 'checkout', '-B', branch, 'origin/main'], root)
  }

  const branchInventory = loadGuestComponents(inventoryPath)
  const merged = applyUpdates(branchInventory, summary.updates)
  writeFileSync(inventoryPath, JSON.stringify(merged, null, 2) + '\n')

  const status = runCmd(
    ['git', 'status', '--porcelain', '--', 'guest-agent/components.json'],
    root,
  )
  if (!status) return { action: 'noop', branch }

  const allUpdatedIds = diffUpdatedIds(mainInventory, merged)
  const title = formatPrTitle(
    allUpdatedIds.length > 0 ? allUpdatedIds : summary.updates.map((u) => u.id),
  )
  const body = formatPrBody(summary.lane, summary.updates, summary.errors)

  runCmd(['git', 'add', 'guest-agent/components.json'], root)
  runCmd(['git', 'commit', '-m', title], root)
  runCmd(['git', 'push', '-u', 'origin', branch], root)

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
    return { action: 'updated', branch, pr: `#${existing.number}` }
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
  return { action: 'created', branch, pr: url }
}

function loadCache(path?: string): HttpCache {
  if (!path || !existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as HttpCache
  } catch {
    return {}
  }
}

function saveCache(path: string | undefined, cache: HttpCache): void {
  if (!path) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(cache, null, 2) + '\n')
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const arg = (name: string) => {
    const i = argv.indexOf(name)
    return i < 0 ? undefined : argv[i + 1]
  }
  const has = (name: string) => argv.includes(name)

  const lane = arg('--lane')
  if (lane !== 'hourly' && lane !== 'daily') {
    console.error(
      'usage: check-updates.ts --lane hourly|daily [--inventory <path>] [--cache <path>] [--write] [--open-pr] [--json]',
    )
    process.exit(1)
  }

  const inventoryPath = resolve(arg('--inventory') ?? DEFAULT_INVENTORY_PATH)
  const cachePath = arg('--cache') ? resolve(arg('--cache')!) : undefined
  const inventory = loadGuestComponents(inventoryPath)
  const cache = loadCache(cachePath)

  const summary = await checkUpdates({
    lane,
    inventory,
    cache,
    githubToken: process.env.GITHUB_TOKEN,
  })
  saveCache(cachePath, summary.cache)

  if (has('--write') && summary.updates.length > 0 && !has('--open-pr')) {
    const next = applyUpdates(inventory, summary.updates)
    writeFileSync(inventoryPath, JSON.stringify(next, null, 2) + '\n')
  }

  let prResult:
    | { action: 'created' | 'updated' | 'noop'; branch?: string; pr?: string }
    | undefined
  if (has('--open-pr')) {
    prResult = syncUpdatePr(
      resolve(import.meta.dir, '..'),
      inventoryPath,
      summary,
    )
  }

  if (has('--json')) {
    console.log(JSON.stringify({ ...summary, prResult }, null, 2))
  } else {
    console.log(
      `lane=${summary.lane} checked=${summary.checked.length} updates=${summary.updates.length} errors=${summary.errors.length}`,
    )
    for (const u of summary.updates) {
      console.log(
        `  update ${u.id}: ${u.fromVersion} -> ${u.toVersion} (${u.digestSource})`,
      )
    }
    for (const err of summary.errors) {
      console.error(`  error ${err.id} (${err.kind}): ${err.reason}`)
    }
    if (prResult) {
      console.log(
        `  pr: ${prResult.action}${prResult.pr ? ` ${prResult.pr}` : ''}`,
      )
    }
  }
}
