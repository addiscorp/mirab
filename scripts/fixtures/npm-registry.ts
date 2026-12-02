// A stand-in npm registry for tests that run real `bun install`: real
// tarballs, real sha512 integrity, served from its own process (a caller that
// runs Bun synchronously, like syncUpdatePr, would block a server on its own
// event loop). Nothing leaves 127.0.0.1.
//
//   const reg = await startRegistry(dir, [{ name, version, json?, files? }])
//   reg.url, reg.integrity(name, version), reg.stop()
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface FakePackage {
  /** The registry name, and the exact version it publishes. */
  name: string
  version: string
  /** More package.json fields: bin, scripts, os, cpu, libc, optionalDependencies… */
  json?: Record<string, unknown>
  /** More files in the tarball, by path under package/. */
  files?: Record<string, string>
}

export interface Registry {
  url: string
  integrity(name: string, version: string): string
  stop(): void
}

export async function startRegistry(
  dir: string,
  packages: FakePackage[],
): Promise<Registry> {
  const packuments: Record<
    string,
    { name: string; versions: Record<string, unknown> }
  > = {}
  const integrity: Record<string, string> = {}
  const tarballs: Record<string, string> = {}
  for (const p of packages) {
    const key = `${p.name.replace('/', '__')}-${p.version}`
    const root = join(dir, key)
    const json = { name: p.name, version: p.version, ...p.json }
    mkdirSync(join(root, 'package'), { recursive: true })
    writeFileSync(join(root, 'package/package.json'), JSON.stringify(json))
    for (const [path, content] of Object.entries(p.files ?? {})) {
      mkdirSync(join(root, 'package', path, '..'), { recursive: true })
      writeFileSync(join(root, 'package', path), content)
    }
    const tgz = join(dir, `${key}.tgz`)
    const r = spawnSync('tar', ['-czf', tgz, '-C', root, 'package'])
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`)
    const sri = `sha512-${new Bun.CryptoHasher('sha512').update(readFileSync(tgz)).digest('base64')}`
    integrity[`${p.name}@${p.version}`] = sri
    // Where npm puts it (<name>/-/<basename>-<version>.tgz): Bun records a
    // tarball anywhere else as a URL in bun.lock, which a lockfile check
    // refuses.
    const at = `${p.name}/-/${p.name.split('/').pop()}-${p.version}.tgz`
    tarballs[at] = tgz
    packuments[p.name] ??= { name: p.name, versions: {} }
    packuments[p.name]!.versions[p.version] = {
      ...json,
      dist: { tarball: `/${at}`, integrity: sri },
    }
  }
  const server = join(dir, 'registry-server.ts')
  writeFileSync(
    server,
    `const packuments = ${JSON.stringify(packuments)}
const tarballs = ${JSON.stringify(tarballs)}
const s = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname).slice(1)
    const base = 'http://127.0.0.1:' + s.port
    const doc = packuments[path]
    if (doc) {
      const versions = {}
      for (const [v, m] of Object.entries(doc.versions)) {
        versions[v] = { ...m, dist: { ...m.dist, tarball: base + m.dist.tarball } }
      }
      const latest = Object.keys(versions).at(-1)
      return Response.json({ ...doc, 'dist-tags': { latest }, versions })
    }
    if (tarballs[path]) return new Response(Bun.file(tarballs[path]))
    return new Response('not found', { status: 404 })
  },
})
console.log(s.port)
`,
  )
  const proc = Bun.spawn(['bun', server], { stdout: 'pipe' })
  const reader = proc.stdout.getReader()
  let port = ''
  while (!port.includes('\n')) {
    const { value, done } = await reader.read()
    if (done) throw new Error('stand-in registry did not start')
    port += new TextDecoder().decode(value)
  }
  return {
    url: `http://127.0.0.1:${port.trim()}`,
    integrity: (name, version) => {
      const v = integrity[`${name}@${version}`]
      if (!v) throw new Error(`no ${name}@${version}`)
      return v
    },
    stop: () => proc.kill(),
  }
}

/** Environment for a Bun install against `registry`, with its own cache. */
export function registryEnv(registry: Registry, cache: string) {
  return {
    ...process.env,
    BUN_CONFIG_REGISTRY: registry.url,
    BUN_INSTALL_CACHE_DIR: cache,
  }
}
