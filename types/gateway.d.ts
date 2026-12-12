import { type Upstream } from 'rixse';
import { type Isolation } from './isolation';
import { type StationConfig } from './station/config';
/** Default workerd compatibility date (well past SQLite Durable Objects). */
export declare const DEFAULT_COMPATIBILITY_DATE = "2026-01-01";
/** Guest tmpfs directory holding the generated config.capnp and worker script. */
export declare const GUEST_GATEWAY_DIR = "/run/mirab-gateway";
/** Guest mount point for persistent SQLite Durable Object storage. */
export declare const GUEST_STATE_DIR = "/state";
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
export declare const DEFAULT_GATEWAY_WORKER = "import { DurableObject } from 'cloudflare:workers'\n\nexport class AgentGatewayDO extends DurableObject {\n  constructor(ctx, env) {\n    super(ctx, env)\n    this.sockets = new Map()\n    this.initialized = false\n  }\n\n  ensureSchema() {\n    if (this.initialized) return\n    this.ctx.storage.sql.exec(`\n      CREATE TABLE IF NOT EXISTS messages (\n        id INTEGER PRIMARY KEY AUTOINCREMENT,\n        channel TEXT NOT NULL,\n        role TEXT NOT NULL,\n        content TEXT NOT NULL,\n        created_at TEXT NOT NULL\n      )\n    `)\n    this.initialized = true\n  }\n\n  insertMessage(channel, role, content) {\n    this.ensureSchema()\n    const createdAt = new Date().toISOString()\n    const rows = this.ctx.storage.sql\n      .exec(\n        'INSERT INTO messages (channel, role, content, created_at) VALUES (?, ?, ?, ?) RETURNING id, channel, role, content, created_at',\n        channel,\n        role,\n        content,\n        createdAt,\n      )\n      .toArray()\n    return rows[0]\n  }\n\n  recentMessages(channel, limit = 50) {\n    this.ensureSchema()\n    const n = Math.min(500, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 50))\n    return this.ctx.storage.sql\n      .exec(\n        'SELECT id, channel, role, content, created_at FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?',\n        channel,\n        n,\n      )\n      .toArray()\n      .reverse()\n  }\n\n  broadcast(channel, payload) {\n    const encoded = JSON.stringify(payload)\n    for (const [socket, meta] of this.sockets.entries()) {\n      if (meta.channel !== channel) continue\n      try {\n        socket.send(encoded)\n      } catch {\n        this.sockets.delete(socket)\n      }\n    }\n  }\n\n  async handleUserTurn(channel, content) {\n    const userMessage = this.insertMessage(channel, 'user', content)\n    if (this.env.AGENT_LOOP) {\n      const history = this.recentMessages(channel, 50)\n      const res = await this.env.AGENT_LOOP.fetch('http://agent.local/turn', {\n        method: 'POST',\n        headers: { 'content-type': 'application/json' },\n        body: JSON.stringify({ channel, content, history }),\n      })\n      const ct = res.headers.get('content-type') || ''\n      let replyText = ''\n      if (ct.includes('application/json')) {\n        const data = await res.json()\n        replyText = String(data.content ?? data.text ?? data.reply ?? JSON.stringify(data))\n      } else {\n        replyText = await res.text()\n      }\n      const reply = this.insertMessage(channel, 'assistant', replyText)\n      this.broadcast(channel, { type: 'message', ...reply })\n      return { ok: true, message: userMessage, reply }\n    }\n    const ack = {\n      type: 'ack',\n      ok: true,\n      ...userMessage,\n      echo: content,\n    }\n    this.broadcast(channel, ack)\n    return ack\n  }\n\n  async handleMcp(request) {\n    if (this.env.MCP_ENABLED !== '1') {\n      return Response.json(\n        { error: 'MCP is disabled; start with --mcp to enable' },\n        { status: 404 },\n      )\n    }\n    if (this.env.AGENT_LOOP) {\n      return this.env.AGENT_LOOP.fetch('http://agent.local/mcp', {\n        method: 'POST',\n        headers: { 'content-type': 'application/json' },\n        body: await request.text(),\n      })\n    }\n    let body\n    try {\n      body = await request.json()\n    } catch {\n      return Response.json(\n        {\n          jsonrpc: '2.0',\n          id: null,\n          error: { code: -32700, message: 'Parse error' },\n        },\n        { status: 400 },\n      )\n    }\n    const id = body?.id ?? null\n    const method = body?.method\n    const params = body?.params ?? {}\n    if (method === 'initialize') {\n      return Response.json({\n        jsonrpc: '2.0',\n        id,\n        result: {\n          protocolVersion: '2024-11-05',\n          capabilities: { tools: {} },\n          serverInfo: { name: 'mirab-agent-gateway', version: '0.1.0' },\n        },\n      })\n    }\n    if (method === 'notifications/initialized') {\n      return new Response(null, { status: 202 })\n    }\n    if (method === 'ping') {\n      return Response.json({ jsonrpc: '2.0', id, result: {} })\n    }\n    if (method === 'tools/list') {\n      return Response.json({\n        jsonrpc: '2.0',\n        id,\n        result: {\n          tools: [\n            {\n              name: 'gateway_status',\n              description: 'Return gateway health and persisted SQLite message stats.',\n              inputSchema: { type: 'object', properties: {} },\n            },\n            {\n              name: 'channel_history',\n              description: 'Return recent persisted messages for a channel.',\n              inputSchema: {\n                type: 'object',\n                properties: {\n                  channel: { type: 'string' },\n                  limit: { type: 'integer' },\n                },\n              },\n            },\n          ],\n        },\n      })\n    }\n    if (method === 'tools/call') {\n      this.ensureSchema()\n      const name = params?.name\n      const args = params?.arguments ?? {}\n      if (name === 'gateway_status') {\n        const countRow = this.ctx.storage.sql\n          .exec('SELECT COUNT(*) AS count FROM messages')\n          .toArray()[0]\n        const channels = this.ctx.storage.sql\n          .exec('SELECT DISTINCT channel FROM messages ORDER BY channel')\n          .toArray()\n          .map((r) => r.channel)\n        return Response.json({\n          jsonrpc: '2.0',\n          id,\n          result: {\n            content: [\n              {\n                type: 'text',\n                text: JSON.stringify({\n                  ok: true,\n                  service: 'mirab-agent-gateway',\n                  mcp: true,\n                  hasAgentLoop: false,\n                  messages: Number(countRow?.count ?? 0),\n                  channels,\n                }),\n              },\n            ],\n          },\n        })\n      }\n      if (name === 'channel_history') {\n        const channel = typeof args.channel === 'string' && args.channel ? args.channel : 'default'\n        const limit = typeof args.limit === 'number' ? args.limit : 50\n        const messages = this.recentMessages(channel, limit)\n        return Response.json({\n          jsonrpc: '2.0',\n          id,\n          result: {\n            content: [\n              {\n                type: 'text',\n                text: JSON.stringify({ channel, messages }),\n              },\n            ],\n          },\n        })\n      }\n      return Response.json({\n        jsonrpc: '2.0',\n        id,\n        error: { code: -32602, message: `Unknown tool: ${String(name)}` },\n      })\n    }\n    return Response.json({\n      jsonrpc: '2.0',\n      id,\n      error: { code: -32601, message: `Method not found: ${String(method)}` },\n    })\n  }\n\n  async fetch(request) {\n    const url = new URL(request.url)\n    const pathname = url.pathname\n    if (request.method === 'GET' && pathname === '/health') {\n      this.ensureSchema()\n      return Response.json({\n        ok: true,\n        service: 'mirab-agent-gateway',\n        mcp: this.env.MCP_ENABLED === '1',\n        hasAgentLoop: Boolean(this.env.AGENT_LOOP),\n      })\n    }\n    if (request.method === 'GET' && pathname === '/channel/history') {\n      const channel = url.searchParams.get('channel') || 'default'\n      const limit = Number(url.searchParams.get('limit') || '50')\n      return Response.json({\n        channel,\n        messages: this.recentMessages(channel, limit),\n      })\n    }\n    if (request.method === 'POST' && pathname === '/mcp') {\n      return this.handleMcp(request)\n    }\n    if (\n      request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&\n      (pathname === '/channel' || pathname === '/')\n    ) {\n      this.ensureSchema()\n      const channel = url.searchParams.get('channel') || 'default'\n      const pair = new WebSocketPair()\n      const [client, server] = Object.values(pair)\n      server.accept()\n      this.sockets.set(server, { channel })\n      server.addEventListener('message', (event) => {\n        void (async () => {\n          const raw = typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data)\n          let content = raw\n          let targetChannel = channel\n          try {\n            const parsed = JSON.parse(raw)\n            if (parsed && typeof parsed === 'object') {\n              if (typeof parsed.content === 'string') content = parsed.content\n              else if (typeof parsed.text === 'string') content = parsed.text\n              if (typeof parsed.channel === 'string' && parsed.channel)\n                targetChannel = parsed.channel\n            }\n          } catch {\n            // Plain text message.\n          }\n          try {\n            await this.handleUserTurn(targetChannel, content)\n          } catch (err) {\n            try {\n              server.send(\n                JSON.stringify({\n                  type: 'error',\n                  error: err instanceof Error ? err.message : String(err),\n                }),\n              )\n            } catch {}\n          }\n        })()\n      })\n      const cleanup = () => this.sockets.delete(server)\n      server.addEventListener('close', cleanup)\n      server.addEventListener('error', cleanup)\n      return new Response(null, { status: 101, webSocket: client })\n    }\n    if (request.method === 'POST' && pathname === '/channel') {\n      const ct = request.headers.get('content-type') || ''\n      let channel = url.searchParams.get('channel') || 'default'\n      let content = ''\n      if (ct.includes('application/json')) {\n        const body = await request.json()\n        content = String(body?.content ?? body?.text ?? '')\n        if (typeof body?.channel === 'string' && body.channel) channel = body.channel\n      } else {\n        content = await request.text()\n      }\n      if (!content) {\n        return Response.json({ error: 'Message content is required' }, { status: 400 })\n      }\n      return Response.json(await this.handleUserTurn(channel, content))\n    }\n    if (request.method === 'GET' && pathname === '/channel') {\n      return Response.json(\n        {\n          error: 'WebSocket upgrade required',\n          history: '/channel/history',\n        },\n        { status: 426 },\n      )\n    }\n    return Response.json({ error: 'Not found' }, { status: 404 })\n  }\n}\n\nexport default {\n  async fetch(request, env) {\n    const ns = env.AGENT_GATEWAY_DO ?? env.AgentGatewayDO\n    const id = ns.idFromName('default')\n    return ns.get(id).fetch(request)\n  },\n}\n";
export interface DurableObjectBinding {
    binding: string;
    className: string;
}
export interface WranglerConfig {
    main?: string;
    compatibilityDate?: string;
    compatibilityFlags?: string[];
    classes: DurableObjectBinding[];
    env: Record<string, string>;
}
export interface WorkerdConfigOptions {
    /** Path to the worker ES module inside the guest (relative to `configGuestDir`,
     *  or absolute under `configGuestDir`). */
    scriptGuestPath: string;
    /** Guest directory holding SQLite Durable Object storage (default `/state`). */
    storageGuestPath?: string;
    /** Durable Object class specs (`ClassName`, `BINDING=ClassName`, or binding objects). */
    classes?: readonly (string | DurableObjectBinding)[];
    /** Guest loopback port workerd listens on (default `8787`). */
    listenPort?: number;
    /** Guest loopback port of the station egress forwarder (default `8790`). */
    egressPort?: number;
    /** Optional guest loopback port of a live agent loop bound as `env.AGENT_LOOP`. */
    agentLoopPort?: number;
    /** Plain text environment bindings (`env.<KEY>`). */
    env?: Record<string, string>;
    /** workerd compatibilityDate (default `'2026-01-01'`). */
    compatibilityDate?: string;
    /** Optional workerd compatibilityFlags (e.g. `['nodejs_compat']`). */
    compatibilityFlags?: readonly string[];
    /** Guest directory where `config.capnp` lives (default `/run/mirab-gateway`). */
    configGuestDir?: string;
}
export interface FrontDoorOptions {
    host?: string;
    port?: number;
    guestVsockPort?: number;
    log?: (line: string) => void;
}
export interface FrontDoor {
    host: string;
    port: number;
    url: string;
    close(): Promise<void>;
}
export interface AttachWorkerdGatewayOptions {
    /** Host path to a Worker script (`.js`/`.mjs`/`.ts`/`.mts`) or `wrangler.json`/`.jsonc`.
     *  Omit to run the built-in AgentGatewayDO Worker. */
    script?: string;
    /** Inline worker ES module source (used when `script` is omitted). */
    source?: string;
    /** Durable Object bindings (`ClassName` or `BINDING=ClassName`). Auto-discovered if omitted. */
    classes?: readonly (string | DurableObjectBinding)[];
    /** Extra Worker environment text bindings. */
    env?: Record<string, string>;
    /** Enable `/mcp` on the default AgentGatewayDO Worker (`MCP_ENABLED=1`). */
    mcp?: boolean;
    /** Optional guest loopback port of a live agent loop bound as `env.AGENT_LOOP`. */
    agentLoopPort?: number;
    /** Guest loopback port where workerd listens (default `8787`). */
    guestPort?: number;
    /** Guest vsock port for incoming host connections (default `9102`). */
    ingressVsockPort?: number;
    /** Guest loopback port for outbound station egress (default `8790`). */
    egressPort?: number;
    /** Host vsock port for outbound station egress (default `9101`). */
    egressHostPort?: number;
    /** Guest directory holding SQLite Durable Object storage (default `/state`). */
    storageGuestPath?: string;
    /** workerd compatibilityDate (default `'2026-01-01'`). */
    compatibilityDate?: string;
    /** workerd compatibilityFlags. */
    compatibilityFlags?: readonly string[];
    /** Readiness timeout in ms (default `15_000`). */
    readyTimeoutMs?: number;
    log?: (line: string) => void;
}
export interface AttachedWorkerdGateway {
    guestPort: number;
    ingressVsockPort: number;
    classes: DurableObjectBinding[];
    stop(): Promise<void>;
}
export interface StartGatewayOptions {
    /** Host script (`.js`/`.mjs`/`.ts`/`.mts`) or `wrangler.json`/`.jsonc`; omit for built-in Agent Gateway DO. */
    script?: string;
    /** Project directory synced into `/workspace` (default `.`). */
    project?: string;
    /** Persistent host directory mounted live at `/state` (default `<project>/.mirab/state`). */
    storage?: string;
    /** Host front-door bind address (default `127.0.0.1`). */
    host?: string;
    /** Host front-door port (default `8787`). */
    port?: number;
    /** Durable Object bindings (`ClassName` or `BINDING=ClassName`). */
    classes?: readonly string[];
    /** Allowed outbound HTTPS domains through the station. */
    allow?: readonly string[];
    /** Enable `/mcp` on the default Agent Gateway DO. */
    mcp?: boolean;
    /** Extra Worker environment text bindings. */
    env?: Record<string, string>;
    /** mirab config directory (default `~/.config/mirab`). */
    configDir?: string;
    /** Station config override (loaded optionally from `station.json` if omitted). */
    station?: StationConfig;
    /** Where egress audit decisions go (default `<configDir>/egress.log`). */
    auditLog?: string;
    /** Optional test upstream override for the station. */
    opened?: (host: string) => Promise<Upstream>;
    signal?: AbortSignal;
    log?: (line: string) => void;
}
export interface RunningGateway {
    url: string;
    host: string;
    port: number;
    storageDir: string;
    iso: Isolation;
    close(): Promise<void>;
}
/** Convert `AgentGatewayDO` -> `AGENT_GATEWAY_DO`, `Counter` -> `COUNTER`. */
export declare function toUpperBindingName(className: string): string;
/** Discover exported Durable Object class names from an ES module script. */
export declare function discoverDurableObjectClasses(source: string): string[];
/**
 * Parse a Durable Object class specification:
 * - `"BINDING=ClassName"` -> exact single binding `{ binding, className }`
 * - `"ClassName"` -> bound as both `ClassName` and its `UPPER_SNAKE` alias (deduplicated)
 */
export declare function parseClassSpec(spec: string): DurableObjectBinding[];
/** Normalize a mixed list of class specs and explicit bindings, deduplicating bindings. */
export declare function normalizeBindings(specs: readonly (string | DurableObjectBinding)[] | undefined): DurableObjectBinding[];
/**
 * Parse a `wrangler.json` / `wrangler.jsonc` file into workerd config inputs.
 * Outbound egress is never taken from wrangler config: `renderWorkerdConfig`
 * always forces `globalOutbound = "egress"` through mirab's station proxy.
 */
export declare function parseWranglerConfig(text: string, sourceName?: string): WranglerConfig;
/**
 * Resolve a path declared by an untrusted manifest (e.g. `agent/agent.ts`'s
 * `worker.script` or `worker.storage`) strictly inside `projectRoot`.
 */
export declare function resolveContainedPath(projectRoot: string, candidate: string, label: string): string;
/**
 * Render a valid `workerd` Cap'n Proto configuration.
 *
 * `globalOutbound` is ALWAYS pinned to `"egress"` (`127.0.0.1:${egressPort}`
 * HTTP proxy), guaranteeing every outbound fetch leaves through mirab's
 * station proxy and can never bypass egress policy.
 */
export declare function renderWorkerdConfig(options: WorkerdConfigOptions): string;
/**
 * Single host TCP reverse-proxy front door over vsock.
 *
 * Bridges every incoming TCP connection directly to `iso.connectGuest(port)`
 * without parsing HTTP, so HTTP/1.1, SSE, and WebSockets all work identically.
 */
export declare function startFrontDoor(iso: Pick<Isolation, 'connectGuest'>, options?: FrontDoorOptions): Promise<FrontDoor>;
/** Load and prepare the worker script, bindings, compatibility settings and env. */
export declare function resolveWorkerBundle(options: {
    script?: string;
    source?: string;
    classes?: readonly (string | DurableObjectBinding)[];
    env?: Record<string, string>;
    mcp?: boolean;
    compatibilityDate?: string;
    compatibilityFlags?: readonly string[];
}): {
    source: string;
    classes: DurableObjectBinding[];
    env: Record<string, string>;
    compatibilityDate: string;
    compatibilityFlags?: readonly string[];
};
/**
 * Install the generated Cap'n Proto config + Worker script into a running VM,
 * start `mirab-guest-agent --forward` (if not already listening),
 * `mirab-guest-agent --ingress`, and `workerd serve` inside a held process
 * tree, and wait until `workerd` responds over vsock ingress.
 */
export declare function attachWorkerdGateway(iso: Isolation, options?: AttachWorkerdGatewayOptions): Promise<AttachedWorkerdGateway>;
/** Whether a guest VM has `/usr/local/bin/workerd` available. */
export declare function guestHasWorkerd(iso: Isolation): Promise<boolean>;
/**
 * Boot a dedicated microVM running `workerd` with persistent SQLite `/state`,
 * station egress proxy (`egress: 'block'`), and a host TCP front door.
 */
export declare function startGateway(options?: StartGatewayOptions): Promise<RunningGateway>;
