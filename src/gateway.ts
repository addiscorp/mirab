// Cloudflare workerd gateway inside a mirab microVM: SQLite-backed Durable
// Objects on a live persistent host share (/state), outbound HTTP forced
// through the station's egress proxy (globalOutbound = "egress"), and a single
// host TCP reverse-proxy front door over vsock (HTTP/1.1, SSE, WebSockets).
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { homedir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
} from 'node:path'
import { projectAgent, type Upstream } from 'rixse'
import { z } from 'zod'
import { approvedReach } from './agent/approved'
import { requireVm, startVm, vmBackend, type Isolation } from './isolation'
import type { Channel } from './isolation/session'
import {
  EGRESS_GUEST_PORT,
  EGRESS_HOST_PORT,
  INGRESS_GUEST_PORT,
  INGRESS_VSOCK_PORT,
} from './isolation/vz'
import { guestEnvironment } from './spawn-vm'
import { shellQuote } from './spawn-adapters/types'
import { privateSessionsDirectory } from './spawn-sessions'
import { loadStationConfig, type StationConfig } from './station/config'
import { vmStation, type VmStation } from './station/gateway'

/** Default workerd compatibility date (well past SQLite Durable Objects). */
export const DEFAULT_COMPATIBILITY_DATE = '2026-01-01'
/** Guest tmpfs directory holding the generated config.capnp and worker script. */
export const GUEST_GATEWAY_DIR = '/run/mirab-gateway'
/** Guest mount point for persistent SQLite Durable Object storage. */
export const GUEST_STATE_DIR = '/state'

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/
const DO_CLASS_RE =
  /\bexport\s+class\s+([A-Za-z_$][\w$]*)\s+extends\s+(?:[A-Za-z_$][\w$]*\.)?DurableObject\b/g

/**
 * Built-in default Agent Gateway Worker + SQLite-backed Durable Object.
 *
 * Routes:
 * - `GET /health`: service status, MCP flag, and agent-loop binding status
 * - `GET /channel` (or `/` with WebSocket upgrade): WebSocket channel with
 *   SQLite message persistence; forwards turns to `env.AGENT_LOOP` when bound,
 *   or echoes/acks cleanly standalone
 * - `POST /channel`: HTTP helper to post a message to a channel
 * - `GET /channel/history`: recent persisted SQLite messages
 * - `POST /mcp`: JSON-RPC 2.0 MCP endpoint when `env.MCP_ENABLED === '1'`
 *   (forwards to `env.AGENT_LOOP` when bound, otherwise serves built-in status
 *   and history tools; returns 404 when disabled)
 */
export const DEFAULT_GATEWAY_WORKER = `import { DurableObject } from 'cloudflare:workers'

export class AgentGatewayDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sockets = new Map()
    this.initialized = false
  }

  ensureSchema() {
    if (this.initialized) return
    this.ctx.storage.sql.exec(\`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    \`)
    this.initialized = true
  }

  insertMessage(channel, role, content) {
    this.ensureSchema()
    const createdAt = new Date().toISOString()
    const rows = this.ctx.storage.sql
      .exec(
        'INSERT INTO messages (channel, role, content, created_at) VALUES (?, ?, ?, ?) RETURNING id, channel, role, content, created_at',
        channel,
        role,
        content,
        createdAt,
      )
      .toArray()
    return rows[0]
  }

  recentMessages(channel, limit = 50) {
    this.ensureSchema()
    const n = Math.min(500, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 50))
    return this.ctx.storage.sql
      .exec(
        'SELECT id, channel, role, content, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?',
        channel,
        n,
      )
      .toArray()
      .reverse()
  }

  broadcast(channel, payload) {
    const encoded = JSON.stringify(payload)
    for (const [socket, meta] of this.sockets.entries()) {
      if (meta.channel !== channel) continue
      try {
        socket.send(encoded)
      } catch {
        this.sockets.delete(socket)
      }
    }
  }

  async handleUserTurn(channel, content) {
    const userMessage = this.insertMessage(channel, 'user', content)
    if (this.env.AGENT_LOOP) {
      const history = this.recentMessages(channel, 50)
      const res = await this.env.AGENT_LOOP.fetch('http://agent.local/turn', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, content, history }),
      })
      const ct = res.headers.get('content-type') || ''
      let replyText = ''
      if (ct.includes('application/json')) {
        const data = await res.json()
        replyText = String(data.content ?? data.text ?? data.reply ?? JSON.stringify(data))
      } else {
        replyText = await res.text()
      }
      const reply = this.insertMessage(channel, 'assistant', replyText)
      this.broadcast(channel, { type: 'message', ...reply })
      return { ok: true, message: userMessage, reply }
    }
    const ack = {
      type: 'ack',
      ok: true,
      ...userMessage,
      echo: content,
    }
    this.broadcast(channel, ack)
    return ack
  }

  async handleMcp(request) {
    if (this.env.MCP_ENABLED !== '1') {
      return Response.json(
        { error: 'MCP is disabled; start with --mcp to enable' },
        { status: 404 },
      )
    }
    if (this.env.AGENT_LOOP) {
      return this.env.AGENT_LOOP.fetch('http://agent.local/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: await request.text(),
      })
    }
    let body
    try {
      body = await request.json()
    } catch {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        { status: 400 },
      )
    }
    const id = body?.id ?? null
    const method = body?.method
    const params = body?.params ?? {}
    if (method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mirab-agent-gateway', version: '0.1.0' },
        },
      })
    }
    if (method === 'notifications/initialized') {
      return new Response(null, { status: 202 })
    }
    if (method === 'ping') {
      return Response.json({ jsonrpc: '2.0', id, result: {} })
    }
    if (method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'gateway_status',
              description: 'Return gateway health and persisted SQLite message stats.',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'channel_history',
              description: 'Return recent persisted messages for a channel.',
              inputSchema: {
                type: 'object',
                properties: {
                  channel: { type: 'string' },
                  limit: { type: 'integer' },
                },
              },
            },
          ],
        },
      })
    }
    if (method === 'tools/call') {
      this.ensureSchema()
      const name = params?.name
      const args = params?.arguments ?? {}
      if (name === 'gateway_status') {
        const countRow = this.ctx.storage.sql
          .exec('SELECT COUNT(*) AS count FROM messages')
          .toArray()[0]
        const channels = this.ctx.storage.sql
          .exec('SELECT DISTINCT channel FROM messages ORDER BY channel')
          .toArray()
          .map((r) => r.channel)
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  service: 'mirab-agent-gateway',
                  mcp: true,
                  hasAgentLoop: false,
                  messages: Number(countRow?.count ?? 0),
                  channels,
                }),
              },
            ],
          },
        })
      }
      if (name === 'channel_history') {
        const channel = typeof args.channel === 'string' && args.channel ? args.channel : 'default'
        const limit = typeof args.limit === 'number' ? args.limit : 50
        const messages = this.recentMessages(channel, limit)
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ channel, messages }),
              },
            ],
          },
        })
      }
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: \`Unknown tool: \${String(name)}\` },
      })
    }
    return Response.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: \`Method not found: \${String(method)}\` },
    })
  }

  async fetch(request) {
    const url = new URL(request.url)
    const pathname = url.pathname
    if (request.method === 'GET' && pathname === '/health') {
      this.ensureSchema()
      return Response.json({
        ok: true,
        service: 'mirab-agent-gateway',
        mcp: this.env.MCP_ENABLED === '1',
        hasAgentLoop: Boolean(this.env.AGENT_LOOP),
      })
    }
    if (request.method === 'GET' && pathname === '/channel/history') {
      const channel = url.searchParams.get('channel') || 'default'
      const limit = Number(url.searchParams.get('limit') || '50')
      return Response.json({
        channel,
        messages: this.recentMessages(channel, limit),
      })
    }
    if (request.method === 'POST' && pathname === '/mcp') {
      return this.handleMcp(request)
    }
    if (
      request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
      (pathname === '/channel' || pathname === '/')
    ) {
      this.ensureSchema()
      const channel = url.searchParams.get('channel') || 'default'
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      server.accept()
      this.sockets.set(server, { channel })
      server.addEventListener('message', (event) => {
        void (async () => {
          const raw = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data)
          let content = raw
          let targetChannel = channel
          try {
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object') {
              if (typeof parsed.content === 'string') content = parsed.content
              else if (typeof parsed.text === 'string') content = parsed.text
              if (typeof parsed.channel === 'string' && parsed.channel)
                targetChannel = parsed.channel
            }
          } catch {
            // Plain text message.
          }
          try {
            await this.handleUserTurn(targetChannel, content)
          } catch (err) {
            try {
              server.send(
                JSON.stringify({
                  type: 'error',
                  error: err instanceof Error ? err.message : String(err),
                }),
              )
            } catch {}
          }
        })()
      })
      const cleanup = () => this.sockets.delete(server)
      server.addEventListener('close', cleanup)
      server.addEventListener('error', cleanup)
      return new Response(null, { status: 101, webSocket: client })
    }
    if (request.method === 'POST' && pathname === '/channel') {
      const ct = request.headers.get('content-type') || ''
      let channel = url.searchParams.get('channel') || 'default'
      let content = ''
      if (ct.includes('application/json')) {
        const body = await request.json()
        content = String(body?.content ?? body?.text ?? '')
        if (typeof body?.channel === 'string' && body.channel) channel = body.channel
      } else {
        content = await request.text()
      }
      if (!content) {
        return Response.json({ error: 'Message content is required' }, { status: 400 })
      }
      return Response.json(await this.handleUserTurn(channel, content))
    }
    if (request.method === 'GET' && pathname === '/channel') {
      return Response.json(
        {
          error: 'WebSocket upgrade required',
          history: '/channel/history',
        },
        { status: 426 },
      )
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  }
}

export default {
  async fetch(request, env) {
    const ns = env.AGENT_GATEWAY_DO ?? env.AgentGatewayDO
    const id = ns.idFromName('default')
    return ns.get(id).fetch(request)
  },
}
`

export interface DurableObjectBinding {
  binding: string
  className: string
}

export interface WranglerConfig {
  main?: string
  compatibilityDate?: string
  compatibilityFlags?: string[]
  classes: DurableObjectBinding[]
  env: Record<string, string>
}

export interface WorkerdConfigOptions {
  /** Path to the worker ES module inside the guest (relative to `configGuestDir`,
   *  or absolute under `configGuestDir`). */
  scriptGuestPath: string
  /** Guest directory holding SQLite Durable Object storage (default `/state`). */
  storageGuestPath?: string
  /** Durable Object class specs (`ClassName`, `BINDING=ClassName`, or binding objects). */
  classes?: readonly (string | DurableObjectBinding)[]
  /** Guest loopback port workerd listens on (default `8787`). */
  listenPort?: number
  /** Guest loopback port of the station egress forwarder (default `8790`). */
  egressPort?: number
  /** Optional guest loopback port of a live agent loop bound as `env.AGENT_LOOP`. */
  agentLoopPort?: number
  /** Plain text environment bindings (`env.<KEY>`). */
  env?: Record<string, string>
  /** workerd compatibilityDate (default `'2026-01-01'`). */
  compatibilityDate?: string
  /** Optional workerd compatibilityFlags (e.g. `['nodejs_compat']`). */
  compatibilityFlags?: readonly string[]
  /** Guest directory where `config.capnp` lives (default `/run/mirab-gateway`). */
  configGuestDir?: string
}

export interface FrontDoorOptions {
  host?: string
  port?: number
  guestVsockPort?: number
  log?: (line: string) => void
}

export interface FrontDoor {
  host: string
  port: number
  url: string
  close(): Promise<void>
}

export interface AttachWorkerdGatewayOptions {
  /** Host path to a Worker script (`.js`/`.mjs`/`.ts`/`.mts`) or `wrangler.json`/`.jsonc`.
   *  Omit to run the built-in AgentGatewayDO Worker. */
  script?: string
  /** Inline worker ES module source (used when `script` is omitted). */
  source?: string
  /** Durable Object bindings (`ClassName` or `BINDING=ClassName`). Auto-discovered if omitted. */
  classes?: readonly (string | DurableObjectBinding)[]
  /** Extra Worker environment text bindings. */
  env?: Record<string, string>
  /** Enable `/mcp` on the default AgentGatewayDO Worker (`MCP_ENABLED=1`). */
  mcp?: boolean
  /** Optional guest loopback port of a live agent loop bound as `env.AGENT_LOOP`. */
  agentLoopPort?: number
  /** Guest loopback port where workerd listens (default `8787`). */
  guestPort?: number
  /** Guest vsock port for incoming host connections (default `9102`). */
  ingressVsockPort?: number
  /** Guest loopback port for outbound station egress (default `8790`). */
  egressPort?: number
  /** Host vsock port for outbound station egress (default `9101`). */
  egressHostPort?: number
  /** Guest directory holding SQLite Durable Object storage (default `/state`). */
  storageGuestPath?: string
  /** workerd compatibilityDate (default `'2026-01-01'`). */
  compatibilityDate?: string
  /** workerd compatibilityFlags. */
  compatibilityFlags?: readonly string[]
  /** Readiness timeout in ms (default `15_000`). */
  readyTimeoutMs?: number
  log?: (line: string) => void
}

export interface AttachedWorkerdGateway {
  guestPort: number
  ingressVsockPort: number
  classes: DurableObjectBinding[]
  stop(): Promise<void>
}

export interface StartGatewayOptions {
  /** Host script (`.js`/`.mjs`/`.ts`/`.mts`) or `wrangler.json`/`.jsonc`; omit for built-in Agent Gateway DO. */
  script?: string
  /** Project directory synced into `/workspace` (default `.`). */
  project?: string
  /** Persistent host directory mounted live at `/state` (default `<project>/.mirab/state`). */
  storage?: string
  /** Host front-door bind address (default `127.0.0.1`). */
  host?: string
  /** Host front-door port (default `8787`). */
  port?: number
  /** Durable Object bindings (`ClassName` or `BINDING=ClassName`). */
  classes?: readonly string[]
  /** Allowed outbound HTTPS domains through the station. */
  allow?: readonly string[]
  /** Enable `/mcp` on the default Agent Gateway DO. */
  mcp?: boolean
  /** Extra Worker environment text bindings. */
  env?: Record<string, string>
  /** mirab config directory (default `~/.config/mirab`). */
  configDir?: string
  /** Station config override (loaded optionally from `station.json` if omitted). */
  station?: StationConfig
  /** Where egress audit decisions go (default `<configDir>/egress.log`). */
  auditLog?: string
  /** Optional test upstream override for the station. */
  opened?: (host: string) => Promise<Upstream>
  signal?: AbortSignal
  log?: (line: string) => void
}

export interface RunningGateway {
  url: string
  host: string
  port: number
  storageDir: string
  iso: Isolation
  close(): Promise<void>
}

/** Convert `AgentGatewayDO` -> `AGENT_GATEWAY_DO`, `Counter` -> `COUNTER`. */
export function toUpperBindingName(className: string): string {
  return className
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase()
}

function assertIdentifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value))
    throw new Error(
      `${label} must be a valid JS identifier, got ${JSON.stringify(value)}`,
    )
  return value
}

/** Escape a string as a Cap'n Proto double-quoted string literal. */
function capnpString(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\t/g, '\\t') +
    '"'
  )
}

/** Discover exported Durable Object class names from an ES module script. */
export function discoverDurableObjectClasses(source: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of source.matchAll(DO_CLASS_RE)) {
    const name = match[1]
    if (!seen.has(name)) {
      seen.add(name)
      found.push(name)
    }
  }
  return found
}

/**
 * Parse a Durable Object class specification:
 * - `"BINDING=ClassName"` -> exact single binding `{ binding, className }`
 * - `"ClassName"` -> bound as both `ClassName` and its `UPPER_SNAKE` alias (deduplicated)
 */
export function parseClassSpec(spec: string): DurableObjectBinding[] {
  const trimmed = spec.trim()
  const eq = trimmed.indexOf('=')
  if (eq >= 0) {
    const binding = assertIdentifier(
      trimmed.slice(0, eq).trim(),
      'Durable Object binding',
    )
    const className = assertIdentifier(
      trimmed.slice(eq + 1).trim(),
      'Durable Object class',
    )
    return [{ binding, className }]
  }
  const className = assertIdentifier(trimmed, 'Durable Object class')
  const upper = toUpperBindingName(className)
  return upper === className
    ? [{ binding: className, className }]
    : [
        { binding: className, className },
        { binding: upper, className },
      ]
}

/** Normalize a mixed list of class specs and explicit bindings, deduplicating bindings. */
export function normalizeBindings(
  specs: readonly (string | DurableObjectBinding)[] | undefined,
): DurableObjectBinding[] {
  if (!specs?.length) return []
  const result: DurableObjectBinding[] = []
  const seenBindings = new Set<string>()
  for (const item of specs) {
    const entries =
      typeof item === 'string'
        ? parseClassSpec(item)
        : [
            {
              binding: assertIdentifier(item.binding, 'Durable Object binding'),
              className: assertIdentifier(
                item.className,
                'Durable Object class',
              ),
            },
          ]
    for (const entry of entries) {
      if (seenBindings.has(entry.binding)) continue
      seenBindings.add(entry.binding)
      result.push(entry)
    }
  }
  return result
}

/** Strip JSONC comments (`//`, `/* ... *\/`) and trailing commas outside string literals. */
function stripJsonc(text: string): string {
  let noComments = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      noComments += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      noComments += ch
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      if (i < text.length) noComments += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++ // consume '/'
      continue
    }
    noComments += ch
  }
  // Remove trailing commas before '}' or ']' outside string literals.
  let out = ''
  inString = false
  escaped = false
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j])) j++
      if (noComments[j] === '}' || noComments[j] === ']') continue
    }
    out += ch
  }
  return out
}

const wranglerSchema = z
  .object({
    main: z.string().min(1).optional(),
    compatibility_date: z.string().min(1).optional(),
    compatibility_flags: z.array(z.string().min(1)).optional(),
    durable_objects: z
      .object({
        bindings: z
          .array(
            z.object({
              name: z.string().min(1),
              class_name: z.string().min(1),
            }),
          )
          .optional(),
      })
      .optional(),
    vars: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
  })
  .passthrough()

/**
 * Parse a `wrangler.json` / `wrangler.jsonc` file into workerd config inputs.
 * Outbound egress is never taken from wrangler config: `renderWorkerdConfig`
 * always forces `globalOutbound = "egress"` through mirab's station proxy.
 */
export function parseWranglerConfig(
  text: string,
  sourceName = 'wrangler.json',
): WranglerConfig {
  let raw: unknown
  try {
    raw = JSON.parse(stripJsonc(text))
  } catch (e) {
    throw new Error(
      `${sourceName}: invalid JSON/JSONC: ${(e as Error).message}`,
    )
  }
  const parsed = wranglerSchema.safeParse(raw)
  if (!parsed.success)
    throw new Error(
      `${sourceName}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`,
    )
  const data = parsed.data
  const classes: DurableObjectBinding[] = (
    data.durable_objects?.bindings ?? []
  ).map((b) => ({
    binding: assertIdentifier(b.name, 'wrangler durable_objects binding name'),
    className: assertIdentifier(
      b.class_name,
      'wrangler durable_objects class_name',
    ),
  }))
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(data.vars ?? {})) env[k] = String(v)
  return {
    main: data.main,
    compatibilityDate: data.compatibility_date,
    compatibilityFlags: data.compatibility_flags,
    classes,
    env,
  }
}

function isWranglerFile(path: string): boolean {
  const lower = basename(path).toLowerCase()
  const ext = extname(lower)
  return ext === '.json' || ext === '.jsonc'
}

/**
 * Resolve a path declared by an untrusted manifest (e.g. `agent/agent.ts`'s
 * `worker.script` or `worker.storage`) strictly inside `projectRoot`.
 */
export function resolveContainedPath(
  projectRoot: string,
  candidate: string,
  label: string,
): string {
  if (isAbsolute(candidate))
    throw new Error(
      `${label} must be relative to the project directory, got ${JSON.stringify(candidate)}`,
    )
  const root = resolve(projectRoot)
  const target = resolve(root, candidate)
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel))
    throw new Error(
      `${label} escapes the project directory: ${JSON.stringify(candidate)}`,
    )
  return target
}

/**
 * Render a valid `workerd` Cap'n Proto configuration.
 *
 * `globalOutbound` is ALWAYS pinned to `"egress"` (`127.0.0.1:${egressPort}`
 * HTTP proxy), guaranteeing every outbound fetch leaves through mirab's
 * station proxy and can never bypass egress policy.
 */
export function renderWorkerdConfig(options: WorkerdConfigOptions): string {
  const listenPort = options.listenPort ?? INGRESS_GUEST_PORT
  const egressPort = options.egressPort ?? EGRESS_GUEST_PORT
  const storageGuestPath = options.storageGuestPath ?? GUEST_STATE_DIR
  const compatibilityDate =
    options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE
  const configGuestDir = options.configGuestDir ?? GUEST_GATEWAY_DIR
  const bindings = normalizeBindings(options.classes)

  // Cap'n Proto `embed` resolves relative paths against the .capnp directory.
  const prefix = configGuestDir.endsWith('/')
    ? configGuestDir
    : `${configGuestDir}/`
  const embedPath = options.scriptGuestPath.startsWith(prefix)
    ? options.scriptGuestPath.slice(prefix.length)
    : options.scriptGuestPath
  const moduleName = posix.basename(embedPath) || 'worker.js'

  // Unique Durable Object class names in declaration order.
  const uniqueClasses: string[] = []
  const seenClasses = new Set<string>()
  for (const b of bindings) {
    if (!seenClasses.has(b.className)) {
      seenClasses.add(b.className)
      uniqueClasses.push(b.className)
    }
  }

  const services: string[] = [
    `    (name = "main", worker = .mainWorker),`,
    `    (name = "egress", external = (`,
    `      address = ${capnpString(`127.0.0.1:${egressPort}`)},`,
    `      http = (style = proxy),`,
    `    )),`,
    `    (name = "do-storage", disk = (`,
    `      path = ${capnpString(storageGuestPath)},`,
    `      writable = true,`,
    `    )),`,
  ]
  if (options.agentLoopPort !== undefined) {
    services.push(
      `    (name = "agent-loop", external = (`,
      `      address = ${capnpString(`127.0.0.1:${options.agentLoopPort}`)},`,
      `      http = (),`,
      `    )),`,
    )
  }

  const workerLines: string[] = [
    `  modules = [`,
    `    (name = ${capnpString(moduleName)}, esModule = embed ${capnpString(embedPath)}),`,
    `  ],`,
    `  compatibilityDate = ${capnpString(compatibilityDate)},`,
  ]

  if (options.compatibilityFlags?.length) {
    workerLines.push(
      `  compatibilityFlags = [${options.compatibilityFlags.map(capnpString).join(', ')}],`,
    )
  }

  workerLines.push(`  globalOutbound = "egress",`)

  if (uniqueClasses.length) {
    workerLines.push(`  durableObjectNamespaces = [`)
    for (const className of uniqueClasses) {
      workerLines.push(
        `    (className = ${capnpString(className)}, uniqueKey = ${capnpString(`mirab-${className}`)}, enableSql = true),`,
      )
    }
    workerLines.push(`  ],`)
    workerLines.push(`  durableObjectStorage = (localDisk = "do-storage"),`)
  }

  const workerBindings: string[] = []
  for (const b of bindings) {
    workerBindings.push(
      `    (name = ${capnpString(b.binding)}, durableObjectNamespace = ${capnpString(b.className)}),`,
    )
  }
  if (options.agentLoopPort !== undefined) {
    workerBindings.push(`    (name = "AGENT_LOOP", service = "agent-loop"),`)
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    assertIdentifier(key, 'Worker env binding name')
    workerBindings.push(
      `    (name = ${capnpString(key)}, text = ${capnpString(value)}),`,
    )
  }
  if (workerBindings.length) {
    workerLines.push(`  bindings = [`, ...workerBindings, `  ],`)
  }

  return [
    `using Workerd = import "/workerd/workerd.capnp";`,
    ``,
    `const config :Workerd.Config = (`,
    `  services = [`,
    ...services,
    `  ],`,
    `  sockets = [`,
    `    (`,
    `      name = "http",`,
    `      address = ${capnpString(`127.0.0.1:${listenPort}`)},`,
    `      http = (),`,
    `      service = "main",`,
    `    ),`,
    `  ],`,
    `);`,
    ``,
    `const mainWorker :Workerd.Worker = (`,
    ...workerLines,
    `);`,
    ``,
  ].join('\n')
}

const BAD_GATEWAY_RESPONSE =
  'HTTP/1.1 502 Bad Gateway\r\n' +
  'Content-Type: text/plain\r\n' +
  'Content-Length: 16\r\n' +
  'Connection: close\r\n' +
  '\r\n' +
  '502 Bad Gateway\n'

/**
 * Single host TCP reverse-proxy front door over vsock.
 *
 * Bridges every incoming TCP connection directly to `iso.connectGuest(port)`
 * without parsing HTTP, so HTTP/1.1, SSE, and WebSockets all work identically.
 */
export async function startFrontDoor(
  iso: Pick<Isolation, 'connectGuest'>,
  options: FrontDoorOptions = {},
): Promise<FrontDoor> {
  if (!iso.connectGuest)
    throw new Error(
      'VM isolation backend does not support connectGuest (vsock ingress)',
    )
  const connectGuest = iso.connectGuest.bind(iso)
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? INGRESS_GUEST_PORT
  const guestVsockPort = options.guestVsockPort ?? INGRESS_VSOCK_PORT
  const sockets = new Set<Socket>()
  const channels = new Set<Channel>()

  const server = createServer((client) => {
    client.pause()
    sockets.add(client)
    client.on('close', () => sockets.delete(client))

    void (async () => {
      let ch: Channel
      try {
        ch = await connectGuest(guestVsockPort)
      } catch (e) {
        options.log?.(
          `front door: vsock connect(${guestVsockPort}) failed: ${(e as Error).message}`,
        )
        if (!client.destroyed && client.writable) {
          client.end(BAD_GATEWAY_RESPONSE)
        } else {
          client.destroy()
        }
        return
      }
      if (client.destroyed) {
        ch.close()
        return
      }
      channels.add(ch)
      let closed = false
      const closeChannel = () => {
        if (closed) return
        closed = true
        channels.delete(ch)
        ch.close()
      }
      ch.onData((chunk) => {
        if (!client.destroyed && client.writable) client.write(chunk)
      })
      ch.onClose(() => {
        channels.delete(ch)
        closed = true
        if (!client.destroyed) client.end()
      })
      client.on('data', (chunk) => {
        if (!closed) ch.write(chunk)
      })
      // Keep the channel open on client half-close ('end') so HTTP/1.0 responses
      // can finish draining back; close only when the client socket fully closes or errors.
      client.on('close', closeChannel)
      client.on('error', closeChannel)
      client.resume()
    })()
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      rejectListen(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(requestedPort, host)
  })

  const addr = server.address() as AddressInfo
  const boundPort = addr.port
  const formattedHost = host.includes(':') ? `[${host}]` : host
  const url = `http://${formattedHost}:${boundPort}`

  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= new Promise<void>((done) => {
      for (const ch of channels) ch.close()
      channels.clear()
      for (const sock of sockets) sock.destroy()
      sockets.clear()
      server.close(() => done())
    }))

  return { host, port: boundPort, url, close }
}

/** Load and prepare the worker script, bindings, compatibility settings and env. */
export function resolveWorkerBundle(options: {
  script?: string
  source?: string
  classes?: readonly (string | DurableObjectBinding)[]
  env?: Record<string, string>
  mcp?: boolean
  compatibilityDate?: string
  compatibilityFlags?: readonly string[]
}): {
  source: string
  classes: DurableObjectBinding[]
  env: Record<string, string>
  compatibilityDate: string
  compatibilityFlags?: readonly string[]
} {
  let scriptPath = options.script
  let wrangler: WranglerConfig | undefined
  if (scriptPath && isWranglerFile(scriptPath)) {
    const fullWrangler = resolve(scriptPath)
    wrangler = parseWranglerConfig(
      readFileSync(fullWrangler, 'utf8'),
      fullWrangler,
    )
    if (!wrangler.main)
      throw new Error(`${fullWrangler}: missing "main" entry script`)
    scriptPath = resolve(dirname(fullWrangler), wrangler.main)
  }

  let source: string
  let isDefaultWorker = false
  if (scriptPath) {
    const raw = readFileSync(resolve(scriptPath), 'utf8')
    const ext = extname(scriptPath).toLowerCase()
    if (ext === '.ts' || ext === '.mts') {
      const transpiler = new Bun.Transpiler({ loader: 'ts' })
      source = transpiler.transformSync(raw)
    } else {
      source = raw
    }
  } else if (options.source !== undefined) {
    source = options.source
  } else {
    source = DEFAULT_GATEWAY_WORKER
    isDefaultWorker = true
  }

  // Class bindings priority: explicit options.classes > wrangler bindings > auto-discovered.
  let classes: DurableObjectBinding[]
  if (options.classes?.length) {
    classes = normalizeBindings(options.classes)
  } else if (wrangler?.classes.length) {
    classes = normalizeBindings(wrangler.classes)
  } else {
    classes = normalizeBindings(discoverDurableObjectClasses(source))
  }

  const env: Record<string, string> = {
    ...(wrangler?.env ?? {}),
    ...(isDefaultWorker ? { MCP_ENABLED: options.mcp ? '1' : '0' } : {}),
    ...(options.env ?? {}),
  }

  return {
    source,
    classes,
    env,
    compatibilityDate:
      options.compatibilityDate ??
      wrangler?.compatibilityDate ??
      DEFAULT_COMPATIBILITY_DATE,
    compatibilityFlags:
      options.compatibilityFlags ?? wrangler?.compatibilityFlags,
  }
}

/** Probe guest workerd via vsock ingress with a minimal HTTP HEAD request. */
async function probeWorkerdReady(
  connectGuest: (port: number) => Promise<Channel>,
  ingressVsockPort: number,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((done) => {
    let settled = false
    const finish = (ok: boolean, ch?: Channel) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ch?.close()
      done(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    void connectGuest(ingressVsockPort).then(
      (ch) => {
        if (settled) return ch.close()
        let received = ''
        ch.onData((chunk) => {
          received += chunk.toString('latin1')
          if (received.startsWith('HTTP/')) finish(true, ch)
        })
        ch.onClose(() => finish(received.startsWith('HTTP/'), ch))
        ch.write(
          Buffer.from(
            'HEAD /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
          ),
        )
      },
      () => finish(false),
    )
  })
}

/**
 * Install the generated Cap'n Proto config + Worker script into a running VM,
 * start `mirab-guest-agent --forward` (if not already listening),
 * `mirab-guest-agent --ingress`, and `workerd serve` inside a held process
 * tree, and wait until `workerd` responds over vsock ingress.
 */
export async function attachWorkerdGateway(
  iso: Isolation,
  options: AttachWorkerdGatewayOptions = {},
): Promise<AttachedWorkerdGateway> {
  if (!iso.connectGuest)
    throw new Error(
      'VM isolation backend does not support connectGuest (vsock ingress)',
    )
  const guestPort = options.guestPort ?? INGRESS_GUEST_PORT
  const ingressVsockPort = options.ingressVsockPort ?? INGRESS_VSOCK_PORT
  const egressPort = options.egressPort ?? EGRESS_GUEST_PORT
  const egressHostPort = options.egressHostPort ?? EGRESS_HOST_PORT
  const storageGuestPath = options.storageGuestPath ?? GUEST_STATE_DIR
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000

  const bundle = resolveWorkerBundle({
    script: options.script,
    source: options.source,
    classes: options.classes,
    env: options.env,
    mcp: options.mcp,
    compatibilityDate: options.compatibilityDate,
    compatibilityFlags: options.compatibilityFlags,
  })

  const configCapnp = renderWorkerdConfig({
    scriptGuestPath: `${GUEST_GATEWAY_DIR}/worker.js`,
    storageGuestPath,
    classes: bundle.classes,
    listenPort: guestPort,
    egressPort,
    agentLoopPort: options.agentLoopPort,
    env: bundle.env,
    compatibilityDate: bundle.compatibilityDate,
    compatibilityFlags: bundle.compatibilityFlags,
    configGuestDir: GUEST_GATEWAY_DIR,
  })

  await iso.put(`${GUEST_GATEWAY_DIR}/worker.js`, bundle.source, 0o644)
  await iso.put(`${GUEST_GATEWAY_DIR}/config.capnp`, configCapnp, 0o644)

  const egressPortHex = egressPort.toString(16).toUpperCase().padStart(4, '0')
  const pidFile = `${GUEST_GATEWAY_DIR}/workerd.pid`
  const supervisorScript = [
    `set -eu`,
    `mkdir -p ${GUEST_GATEWAY_DIR} ${shellQuote(storageGuestPath)}`,
    `FWD_PID=""`,
    `if ! grep -q ":${egressPortHex} 00000000:0000 0A" /proc/net/tcp 2>/dev/null; then`,
    `  /usr/local/bin/mirab-guest-agent --forward ${egressPort}:${egressHostPort} &`,
    `  FWD_PID=$!`,
    `fi`,
    `/usr/local/bin/mirab-guest-agent --ingress ${ingressVsockPort}:${guestPort} &`,
    `INGRESS_PID=$!`,
    `/usr/local/bin/workerd serve ${GUEST_GATEWAY_DIR}/config.capnp &`,
    `WORKERD_PID=$!`,
    `printf '%s\\n' "$WORKERD_PID" > ${pidFile}`,
    `cleanup() {`,
    `  kill -TERM "$WORKERD_PID" 2>/dev/null || true`,
    `  wait "$WORKERD_PID" 2>/dev/null || true`,
    `  kill -TERM "$INGRESS_PID" 2>/dev/null || true`,
    `  [ -n "$FWD_PID" ] && kill -TERM "$FWD_PID" 2>/dev/null || true`,
    `}`,
    `trap 'cleanup; exit 0' TERM INT`,
    `set +e`,
    `wait "$WORKERD_PID"`,
    `code=$?`,
    `kill -TERM "$INGRESS_PID" 2>/dev/null || true`,
    `[ -n "$FWD_PID" ] && kill -TERM "$FWD_PID" 2>/dev/null || true`,
    `exit "$code"`,
  ].join('\n')

  const ctl = new AbortController()
  const logs: string[] = []
  let exitedEarly = false
  let exitCode: number | undefined

  const running = iso
    .exec(['sh', '-c', supervisorScript], {
      cwd: GUEST_GATEWAY_DIR,
      env: guestEnvironment({}, {}),
      // Keep alive for the lifetime of the gateway (until `stop()` aborts it).
      timeoutMs: 2_147_483_647,
      signal: ctl.signal,
      onLine: async (line) => {
        if (logs.length < 200) logs.push(line)
        options.log?.(`workerd: ${line}`)
      },
    })
    .then(
      (code) => {
        exitedEarly = true
        exitCode = code
        return code
      },
      (err) => {
        exitedEarly = true
        if (logs.length < 200) logs.push((err as Error).message)
        return 1
      },
    )

  const deadline = Date.now() + readyTimeoutMs
  let ready = false
  while (!ready && !exitedEarly && Date.now() < deadline) {
    const remaining = Math.max(100, Math.min(1_000, deadline - Date.now()))
    ready = await probeWorkerdReady(
      iso.connectGuest.bind(iso),
      ingressVsockPort,
      remaining,
    )
    if (!ready && !exitedEarly) await Bun.sleep(100)
  }

  let stopped: Promise<void> | undefined
  const stop = () =>
    (stopped ??= (async () => {
      // Send SIGTERM directly to workerd first so SQLite Durable Objects flush
      // WAL files cleanly onto /state before tearing down the process group.
      if (!exitedEarly) {
        const flushCmd = [
          `if [ -f ${pidFile} ]; then`,
          `  pid=$(cat ${pidFile})`,
          `  kill -TERM "$pid" 2>/dev/null || true`,
          `  i=0`,
          `  while [ "$i" -lt 30 ] && kill -0 "$pid" 2>/dev/null; do`,
          `    sleep 0.1`,
          `    i=$((i + 1))`,
          `  done`,
          `fi`,
        ].join('\n')
        await iso
          .exec(['sh', '-c', flushCmd], {
            cwd: '/',
            env: { PATH: '/usr/bin:/bin' },
            timeoutMs: 5_000,
            signal: new AbortController().signal,
            onLine: async () => {},
          })
          .catch(() => {})
      }
      ctl.abort()
      await Promise.race([running, Bun.sleep(3_000)])
    })())

  if (!ready) {
    await stop()
    const detail = logs.length ? `\n${logs.join('\n')}` : ''
    throw new Error(
      exitedEarly
        ? `workerd exited early (code ${exitCode ?? 'unknown'}) before accepting connections on 127.0.0.1:${guestPort}${detail}`
        : `workerd did not become ready on 127.0.0.1:${guestPort} within ${readyTimeoutMs}ms${detail}`,
    )
  }

  return {
    guestPort,
    ingressVsockPort,
    classes: bundle.classes,
    stop,
  }
}

/** Whether a guest VM has `/usr/local/bin/workerd` available. */
export async function guestHasWorkerd(iso: Isolation): Promise<boolean> {
  const code = await iso
    .exec(['sh', '-c', 'command -v workerd >/dev/null 2>&1'], {
      cwd: '/',
      env: guestEnvironment({}, {}),
      timeoutMs: 5_000,
      signal: new AbortController().signal,
      onLine: async () => {},
    })
    .catch(() => 1)
  return code === 0
}

/**
 * Boot a dedicated microVM running `workerd` with persistent SQLite `/state`,
 * station egress proxy (`egress: 'block'`), and a host TCP front door.
 */
export async function startGateway(
  options: StartGatewayOptions = {},
): Promise<RunningGateway> {
  const configDir = options.configDir ?? join(homedir(), '.config', 'mirab')
  const project = resolve(options.project ?? '.')
  const storageDir = resolve(
    options.storage ?? join(project, '.mirab', 'state'),
  )
  const auditLog = options.auditLog ?? join(configDir, 'egress.log')
  const stationConfig: StationConfig = options.station ??
    (await loadStationConfig(configDir, { optional: true })) ?? {
      harar: { socket: '/var/run/harar.sock' },
      models: {},
    }

  const vm = await requireVm(
    configDir,
    options.log,
    undefined,
    options.signal,
    ['workerd'],
  )
  const vmDir = await mkdtemp(
    join(await privateSessionsDirectory(), 'gateway-'),
  )
  const supportsStateShare = vmBackend() === 'vz'
  if (!supportsStateShare) {
    options.log?.(
      'persistent host /state share requires macOS vz; using VM-local /state for this session',
    )
  }
  const iso = await startVm(
    { ...vm, egress: 'block' },
    project,
    vmDir,
    options.log,
    process.platform,
    supportsStateShare ? { stateDir: storageDir } : {},
  )

  let station: VmStation | undefined
  let attached: AttachedWorkerdGateway | undefined
  let frontDoor: FrontDoor | undefined
  try {
    if (!(await guestHasWorkerd(iso))) {
      throw new Error(
        'VM image does not include the workerd layer; update mirab-guest or rebuild the VM image with workerd',
      )
    }
    const approvedDomains = approvedReach(configDir, project)?.domains ?? []
    const allow = [...new Set([...approvedDomains, ...(options.allow ?? [])])]
    const zone = `gateway-${randomBytes(6).toString('hex')}`
    station = await vmStation({
      project,
      station: stationConfig,
      configDir,
      zone,
      auditLog,
      routes: {},
      allow,
      agent: projectAgent(project),
      upstream: options.opened,
    })
    for (const note of station.notes) options.log?.(note)
    await station.attach(iso)

    attached = await attachWorkerdGateway(iso, {
      script: options.script,
      classes: options.classes,
      env: options.env,
      mcp: options.mcp,
      log: options.log,
    })

    frontDoor = await startFrontDoor(iso, {
      host: options.host,
      port: options.port,
      guestVsockPort: attached.ingressVsockPort,
      log: options.log,
    })

    let closed: Promise<void> | undefined
    const close = () =>
      (closed ??= (async () => {
        await frontDoor?.close().catch(() => {})
        await attached?.stop().catch(() => {})
        await station?.close().catch(() => {})
        await iso.close().catch(() => {})
      })())

    return {
      url: frontDoor.url,
      host: frontDoor.host,
      port: frontDoor.port,
      storageDir,
      iso,
      close,
    }
  } catch (e) {
    await frontDoor?.close().catch(() => {})
    await attached?.stop().catch(() => {})
    await station?.close().catch(() => {})
    await iso.close().catch(() => {})
    throw e
  }
}
