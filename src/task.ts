// A contained task: one command, run to its end in a VM of its own, for a
// program that embeds mirab (`mirab control`'s `task` operation).
//
// What holds, whatever the command does:
// - The VM is new for this task and destroyed after it. It has no network
//   device; its only way out is the station, which lets it reach the domains
//   the task names and the one model route it names, and nothing else.
// - It works on a copy of `workspace`. Nothing but that folder's files is in
//   the VM, and the originals are never written while it runs: what it
//   changed comes back to that folder only when it ends by itself, within
//   `maxSyncBytes`.
// - Every request the station let through or refused is told to the caller
//   as it happens (`onRequest`), from the station's own audit lines, outside
//   the VM. So is every line the command printed (`onOutput`).
// - `stop()` ends the VM from the host: the helper process is killed, so
//   every process in the guest goes with it. A time limit and an output limit
//   do the same.
import { createReadStream, watch, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, posix } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  claudeRoute,
  domainProblem,
  withClaudeRoute,
  type Upstream,
} from 'rixse'
import { requireVm, startVm, type Isolation } from './isolation'
import { hostManifest, syncBack, type SyncResult } from './isolation/sync'
import { privateSessionsDirectory } from './spawn-sessions'
import type { StationConfig } from './station/config'
import { GUEST_PROXY, vmStation } from './station/gateway'
import { hararVault } from './station/vault'
import { guestGitEnvironment } from './spawn-vm'

/** The model routes a task may name: each adds one credential, from harar,
 *  for one host. A task names at most one. */
export const TASK_ROUTES = ['claude'] as const
export type TaskRoute = (typeof TASK_ROUTES)[number]

/** How long after a task's time limit the host ends its VM, whatever the
 *  guest says. */
export const HOST_GRACE_MS = 5_000

export const TASK_LIMITS = {
  /** A task ends by itself, or is ended, within this. */
  maxTimeoutMs: 60 * 60_000,
  /** The most a task may print before it is ended. */
  maxOutputBytes: 64 * 1024 * 1024,
  /** The largest workspace copied in, and the most that comes back. */
  maxWorkspaceBytes: 2 * 1024 * 1024 * 1024,
  maxDomains: 32,
  maxArgs: 256,
  maxSecrets: 8,
  maxSecretBytes: 64 * 1024,
} as const

/** The guest path a secret file may be written to: absolute, plain, and
 *  never inside the workspace (which comes back to the host). */
const SECRET_PATH = /^\/(?!workspace(\/|$))[A-Za-z0-9._\-/]{1,255}$/

/** A secret file's path, if it is one: plain and already normalised
 *  (`//workspace/x` and `/./workspace/x` resolve into the workspace, so a
 *  path that normalises to something else is refused, not rewritten). */
function secretPathOk(path: string): boolean {
  return (
    SECRET_PATH.test(path) &&
    posix.normalize(path) === path &&
    !path.endsWith('/')
  )
}

/** Every secret value a task holds, for scrubbing what it prints. Short
 *  values are left alone: scrubbing them would mangle ordinary output. */
export function secretValues(spec: TaskSpec): string[] {
  const values = [
    ...(spec.secretFiles ?? []).map((f) => f.content),
    ...Object.values(spec.secretEnv ?? {}),
  ]
  // Also each line of a file, so a JSON file's token printed alone is caught.
  const pieces = values.flatMap((v) => [
    v,
    ...v.split(/["\s,:{}]+/).filter((p) => p.length >= 16),
  ])
  return [...new Set(pieces.filter((v) => v.length >= 8))].sort(
    (a, b) => b.length - a.length,
  )
}

/** `line` with every secret value replaced. */
export function scrub(line: string, secrets: string[]): string {
  let out = line
  for (const s of secrets)
    if (out.includes(s)) out = out.split(s).join('[secret]')
  return out
}

export interface TaskSpec {
  /** The program, by name: it must be on the guest image's PATH. */
  program: string
  args: string[]
  /** The folder copied into the VM at /workspace (absolute, on the host). */
  workspace: string
  /** Hosts the VM may reach through the station (TLS, port 443): the allow-list. */
  domains: string[]
  /** The model route whose credential the station adds on the way out. */
  route?: TaskRoute
  /** Extra environment for the program. Never a secret: use `secretEnv`. */
  env?: Record<string, string>
  /** A sign-in the program needs, written into the guest at launch and gone
   *  with the VM: for a program that must hold its own credential (a
   *  subscription CLI signed in as the person). Never under /workspace, so
   *  never synced back; never in an event, a log or the audit; and its bytes
   *  are scrubbed from every line the program prints. */
  secretFiles?: SecretFile[]
  /** Like `secretFiles`, as environment variables for the program. */
  secretEnv?: Record<string, string>
  timeoutMs: number
  maxOutputBytes: number
  /** The most (in bytes) the task's changes may come to and still come back. */
  maxSyncBytes: number
}

export interface SecretFile {
  /** Absolute guest path, outside /workspace. */
  path: string
  content: string
  /** Defaults to 0600. */
  mode?: number
}

/** One request the station decided, from its audit log. Never a key. */
export interface TaskRequest {
  at: string
  /** `connect` (a tunnel to a host), `route` (the model route), or what else it was. */
  kind: string
  /** Where it was going: the host, or the route and path. */
  target: string
  allowed: boolean
  /** The station's own word for what happened (a status, or why not). */
  result: string
}

export type TaskEndReason =
  'exited' | 'stopped' | 'timeout' | 'output_limit' | 'failed'

export interface TaskEnd {
  reason: TaskEndReason
  /** The program's exit code, when it ended by itself. */
  code?: number
  /** What it changed in the workspace, now in that folder (only for `exited`). */
  sync?: SyncResult
  /** Why nothing came back, when it ended by itself and nothing did. */
  note?: string
}

export interface Task {
  id: string
  /** End the VM now, from the host. Resolves when it is gone. */
  stop(): Promise<void>
  done: Promise<TaskEnd>
  /** The VM helper's process id on the host (for a caller proving a stop). */
  pid?: number
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const GUEST_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/** Why a spec can't run, or undefined. Checked before any VM starts. */
export function taskProblem(spec: TaskSpec): string | undefined {
  if (!NAME.test(spec.program))
    return 'program is a name on the guest PATH, not a path'
  if (spec.args.length > TASK_LIMITS.maxArgs) return 'too many arguments'
  if (!spec.workspace.startsWith('/')) return 'workspace is an absolute path'
  if (spec.domains.length > TASK_LIMITS.maxDomains) return 'too many domains'
  for (const d of spec.domains) {
    // No wildcards here: a task names each host it may reach.
    const problem = d.includes('*') ? 'no wildcards' : domainProblem(d)
    if (problem) return `domain ${d}: ${problem}`
  }
  if (spec.route !== undefined && !TASK_ROUTES.includes(spec.route))
    return `route is one of ${TASK_ROUTES.join(', ')}`
  for (const k of Object.keys(spec.env ?? {}))
    if (!ENV_NAME.test(k)) return `env ${k} isn't a variable name`
  const files = spec.secretFiles ?? []
  const secretEnv = Object.entries(spec.secretEnv ?? {})
  if (files.length + secretEnv.length > TASK_LIMITS.maxSecrets)
    return `at most ${TASK_LIMITS.maxSecrets} secrets`
  for (const f of files) {
    if (!secretPathOk(f.path))
      return 'a secret file is an absolute guest path outside /workspace'
    if (Buffer.byteLength(f.content) > TASK_LIMITS.maxSecretBytes)
      return 'a secret file is at most 64 KiB'
    if (f.mode !== undefined && (f.mode & ~0o600) !== 0)
      return 'a secret file is readable by its owner only (mode 0600 or less)'
  }
  for (const [k, v] of secretEnv) {
    if (!ENV_NAME.test(k)) return `secret env ${k} isn't a variable name`
    if (Buffer.byteLength(v) > TASK_LIMITS.maxSecretBytes)
      return 'a secret value is at most 64 KiB'
  }
  if (!(spec.timeoutMs >= 1000 && spec.timeoutMs <= TASK_LIMITS.maxTimeoutMs))
    return 'timeoutMs is between a second and an hour'
  if (!(
    spec.maxOutputBytes >= 1024 &&
    spec.maxOutputBytes <= TASK_LIMITS.maxOutputBytes
  ))
    return 'maxOutputBytes is between 1 KiB and 64 MiB'
  if (!(
    spec.maxSyncBytes >= 0 && spec.maxSyncBytes <= TASK_LIMITS.maxWorkspaceBytes
  ))
    return 'maxSyncBytes is at most 2 GiB'
  return undefined
}

/** How the station says a tunnel it opened ended. */
const PASSED_TUNNEL = new Set([
  'closed',
  'closed by the VM',
  'idle',
  'VM side error',
  'upstream error',
  'opened by the station',
])
/** How it says a route call it sent on ended without a status. */
const PASSED_ROUTE = new Set(['stopped'])

/** A station audit line as a task's request record; undefined for lines
 *  that aren't a request (gateway events). */
export function requestFromAudit(line: string): TaskRequest | undefined {
  let e: Record<string, unknown>
  try {
    e = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof e !== 'object' || e === null || e.kind === 'gateway')
    return undefined
  const kind = String(e.kind ?? '')
  if (!kind) return undefined
  const result = e.result
  const target =
    typeof e.host === 'string'
      ? e.host
      : typeof e.route === 'string'
        ? `${e.route}${typeof e.path === 'string' ? e.path : ''}`
        : typeof e.target === 'string'
          ? e.target
          : ''
  // Default deny, here too: a request counts as let through only when its
  // result is one of the station's own words for "passed on" (rixse
  // egress.ts): a route answered by its upstream (a status), or a tunnel to a
  // listed host that was opened. Any other word is a refusal.
  const text = String(result ?? '')
  const allowed =
    kind === 'route'
      ? typeof result === 'number' || PASSED_ROUTE.has(text)
      : kind === 'connect' && PASSED_TUNNEL.has(text)
  return {
    at: typeof e.at === 'string' ? e.at : new Date().toISOString(),
    kind,
    target,
    allowed,
    result: text,
  }
}

/** Follows a JSON-lines file: `onLine` for each whole line, in order.
 *  `drain()` reads what is there now; `close()` stops. Event-driven: the
 *  file is read when it changes, never on a timer. */
export function follow(path: string, onLine: (line: string) => void) {
  let offset = 0
  let rest = ''
  let chain: Promise<void> = Promise.resolve()
  const read = () =>
    (chain = chain.then(
      () =>
        new Promise<void>((done) => {
          const stream = createReadStream(path, { start: offset })
          stream.on('data', (chunk) => {
            offset += chunk.length
            rest += chunk.toString('utf8')
            let at: number
            while ((at = rest.indexOf('\n')) >= 0) {
              const line = rest.slice(0, at)
              rest = rest.slice(at + 1)
              if (line.trim()) onLine(line)
            }
          })
          stream.on('error', () => done())
          stream.on('close', () => done())
        }),
    ))
  let watcher: FSWatcher | undefined
  return {
    /** Start watching; the file's folder must exist. */
    start(directory: string, name: string) {
      watcher = watch(directory, (_, changed) => {
        if (!changed || String(changed) === name) void read()
      })
    },
    drain: () => read(),
    close: () => watcher?.close(),
  }
}

export interface TaskOptions {
  configDir: string
  spec: TaskSpec
  /** station.json, when there is one: where harar is, and the routes' secrets. */
  station?: StationConfig
  onOutput: (line: string) => void
  onRequest: (request: TaskRequest) => void
  log?: (line: string) => void
  /** Tests: the VM. */
  boot?: (workspace: string, vmDir: string) => Promise<Isolation>
  /** The caller left: an image download for this task's VM stops. */
  signal?: AbortSignal
  /** Tests point the model route and opened hosts at stand-ins. */
  upstream?: string
  opened?: (host: string) => Promise<Upstream>
  /** Tests: where VM state goes instead of mirab's private sessions folder. */
  stateDir?: string
  /** Tests: how long after the time limit the host ends the VM itself. */
  hostGraceMs?: number
}

/** Start a task. Rejects (and leaves nothing running) when the spec is bad
 *  or the VM can't start; otherwise resolves once the command is running. */
export async function startTask(o: TaskOptions): Promise<Task> {
  const { spec } = o
  const problem = taskProblem(spec)
  if (problem) throw new Error(`task: ${problem}`)
  const info = await stat(spec.workspace).catch(() => null)
  if (!info?.isDirectory()) throw new Error('task: workspace is a folder')
  const kb = Number(
    execFileSync('du', ['-sk', spec.workspace], { encoding: 'utf8' }).split(
      /\s+/,
    )[0],
  )
  if (kb * 1024 > TASK_LIMITS.maxWorkspaceBytes)
    throw new Error('task: workspace is larger than 2 GiB')
  const id = `t_${randomBytes(6).toString('hex')}`
  const state = o.stateDir ?? (await privateSessionsDirectory())
  const vmDir = await mkdtemp(join(state, `${id}.vm-`))
  // The record's source: this task's own audit file, outside the VM.
  const auditDir = await mkdtemp(join(state, `${id}.audit-`))
  const auditLog = join(auditDir, 'egress.log')
  const baseline = await hostManifest(spec.workspace)
  const boot =
    o.boot ??
    (async (workspace: string, dir: string) =>
      // No network device: the station is the only way out.
      startVm(
        {
          // The program's own layer (and the layers it needs) is fetched
          // first when this machine doesn't have it yet.
          ...(await requireVm(o.configDir, o.log, undefined, o.signal, [
            spec.program,
          ])),
          egress: 'block',
        },
        workspace,
        dir,
        o.log,
      ))
  const iso = await boot(spec.workspace, vmDir).catch(async (e) => {
    // No VM: nothing of the task stays.
    await rm(auditDir, { recursive: true, force: true })
    await rm(vmDir, { recursive: true, force: true })
    throw e
  })
  const audit = follow(auditLog, (line) => {
    const request = requestFromAudit(line)
    if (request) o.onRequest(request)
  })
  let closed: Promise<void> | undefined
  const close = () =>
    (closed ??= (async () => {
      await station?.close().catch(() => {})
      await iso.close().catch((e) => o.log?.(`closing the VM: ${e.message}`))
      await audit.drain()
      audit.close()
      // Every line has been passed on: the task leaves nothing behind.
      await rm(auditDir, { recursive: true, force: true })
      await rm(vmDir, { recursive: true, force: true })
    })())
  let station: Awaited<ReturnType<typeof vmStation>> | undefined
  let env: Record<string, string>
  try {
    await mkdir(auditDir, { recursive: true })
    audit.start(auditDir, 'egress.log')
    // Without station.json there is no harar to ask: the allow-list still
    // holds, and a route has no credential (the station refuses it, 502).
    const config: StationConfig = o.station ?? {
      harar: { socket: join(auditDir, 'no-harar.sock') },
      models: {},
    }
    const route =
      spec.route === 'claude'
        ? claudeRoute(
            hararVault(config.harar.socket),
            config.models.claude?.token,
            o.upstream,
          )
        : undefined
    if (spec.route && !route)
      throw new Error(
        `task: the ${spec.route} route has no secret: name it under models.${spec.route} in station.json`,
      )
    station = await vmStation({
      // A folder with no .env: a task gets no keys but its route's.
      project: auditDir,
      station: config,
      // The station's escalation state (asks, a person's grants) is this
      // task's own, and goes with it: a refused host is a refusal, told to
      // the caller (onRequest) and kept in egress.log, never an ask waiting
      // in `mirab escalations`. No person watches a task, its agent name is
      // new each time so a grant could never apply, and the caller owns the
      // allow-list (`domains`). With no .env and no rules the gateway keeps
      // nothing else here (no keys, no certificate authority, no inbox).
      configDir: auditDir,
      zone: `task-${id}`,
      auditLog,
      routes: route ? { [spec.route!]: route } : {},
      allow: spec.domains,
      agent: `task:${id}`,
      upstream: o.opened,
    })
    for (const note of station.notes) o.log?.(note)
    await station.attach(iso)
    env = {
      PATH: GUEST_PATH,
      HOME: '/root',
      TERM: 'dumb',
      LANG: 'C.UTF-8',
      ...guestGitEnvironment(),
      ...spec.env,
      ...spec.secretEnv,
      // The proxy last: a task can't point its program around the station.
      HTTPS_PROXY: GUEST_PROXY,
      HTTP_PROXY: GUEST_PROXY,
      https_proxy: GUEST_PROXY,
      http_proxy: GUEST_PROXY,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      ...station.env,
    }
    if (spec.route === 'claude') env = withClaudeRoute(env, GUEST_PROXY)
    // The sign-in, written into this VM only. It goes with the VM.
    for (const f of spec.secretFiles ?? [])
      await iso.put(f.path, f.content, f.mode ?? 0o600)
  } catch (e) {
    await close()
    // Never pass on a message that might quote what was being written.
    throw new Error(scrub((e as Error).message, secretValues(spec)))
  }
  const secrets = secretValues(spec)

  const abort = new AbortController()
  let ended: TaskEndReason | undefined
  let hostTimer: ReturnType<typeof setTimeout> | undefined
  let printed = 0
  const end = (reason: TaskEndReason) => {
    if (ended) return
    ended = reason
    abort.abort()
  }
  const run = iso.exec([spec.program, ...spec.args], {
    cwd: '/workspace',
    env,
    timeoutMs: spec.timeoutMs,
    signal: abort.signal,
    cutLines: 32 * 1024,
    onLine: async (line) => {
      if (ended) return
      printed += Buffer.byteLength(line) + 1
      if (printed > spec.maxOutputBytes) return end('output_limit')
      o.onOutput(scrub(line, secrets))
    },
  })
  // The time limit, held on the host as well: the guest's own limit can be
  // escaped from inside (a process that leaves its group, or stops the guest
  // agent), and a VM that outlives its limit still holds the task's secrets.
  // A little after the guest's limit, the VM itself goes.
  hostTimer = setTimeout(
    () => {
      end('timeout')
      void close()
    },
    spec.timeoutMs + (o.hostGraceMs ?? HOST_GRACE_MS),
  )
  const done = (async (): Promise<TaskEnd> => {
    let code: number | undefined
    let failure: string | undefined
    try {
      code = await run
    } catch (e) {
      failure = (e as Error).message
    }
    clearTimeout(hostTimer)
    if (!ended && code === 124) ended = 'timeout'
    if (ended) {
      // Ended from outside: the VM goes at once, and nothing comes back.
      await close()
      return { reason: ended }
    }
    if (failure !== undefined) {
      await close()
      return { reason: 'failed', note: scrub(failure, secrets) }
    }
    let sync: SyncResult | undefined
    let note: string | undefined
    try {
      const entries = await iso.files!.list('/workspace')
      const size = entries.reduce((n, e) => n + (e.s ?? 0), 0)
      if (size > spec.maxSyncBytes)
        note = `the task left ${size} bytes in its workspace, more than the ${spec.maxSyncBytes} allowed: nothing came back`
      else
        sync = await syncBack({
          root: spec.workspace,
          guestRoot: '/workspace',
          files: iso.files!,
          baseline,
          conflictDir: join(vmDir, 'conflicts'),
        })
    } catch (e) {
      note = `what the task changed couldn't be read back: ${(e as Error).message}`
    }
    await close()
    return {
      reason: 'exited',
      code,
      ...(sync ? { sync } : {}),
      ...(note ? { note } : {}),
    }
  })()
  return {
    id,
    pid: (iso as { pid?: number }).pid,
    stop: async () => {
      end('stopped')
      // Not only the request: the VM itself, now.
      await close()
      await done.catch(() => {})
    },
    done,
  }
}
