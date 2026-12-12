import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { defineAgent } from './agent/define'
import { loadManifest, parseManifest } from './agent/manifest'
import {
  attachWorkerdGateway,
  DEFAULT_GATEWAY_WORKER,
  discoverDurableObjectClasses,
  GUEST_GATEWAY_DIR,
  parseClassSpec,
  parseWranglerConfig,
  renderWorkerdConfig,
  resolveContainedPath,
  resolveWorkerBundle,
  startFrontDoor,
} from './gateway'
import type { Channel, Isolation } from './isolation/session'

async function scratch(prefix: string) {
  await mkdir(resolve('.tmp'), { recursive: true })
  return mkdtemp(join(resolve('.tmp'), prefix))
}

test('discoverDurableObjectClasses finds exported DurableObject subclasses in order', () => {
  expect(discoverDurableObjectClasses(DEFAULT_GATEWAY_WORKER)).toEqual([
    'AgentGatewayDO',
  ])
  const src = `
    class InternalDO extends DurableObject {}
    export class Counter extends DurableObject {}
    export class RoomSession extends workers.DurableObject {}
    export class PlainHelper {}
    export class Counter extends DurableObject {}
  `
  expect(discoverDurableObjectClasses(src)).toEqual(['Counter', 'RoomSession'])
})

test('parseClassSpec handles plain class names, explicit BINDING=ClassName, and rejects bad identifiers', () => {
  expect(parseClassSpec('AgentGatewayDO')).toEqual([
    { binding: 'AgentGatewayDO', className: 'AgentGatewayDO' },
    { binding: 'AGENT_GATEWAY_DO', className: 'AgentGatewayDO' },
  ])
  expect(parseClassSpec('Counter')).toEqual([
    { binding: 'Counter', className: 'Counter' },
    { binding: 'COUNTER', className: 'Counter' },
  ])
  expect(parseClassSpec('DO')).toEqual([{ binding: 'DO', className: 'DO' }])
  expect(parseClassSpec('ROOMS=ChatRoom')).toEqual([
    { binding: 'ROOMS', className: 'ChatRoom' },
  ])
  expect(() => parseClassSpec('bad-name')).toThrow('valid JS identifier')
  expect(() => parseClassSpec('123=Foo')).toThrow('valid JS identifier')
  expect(() => parseClassSpec('OK=bad name')).toThrow('valid JS identifier')
})

test('parseWranglerConfig parses json and jsonc with comments, URLs, trailing commas, DO bindings and vars', () => {
  const jsonc = `{
    // Line comment
    "$schema": "https://developers.cloudflare.com/schemas/wrangler.json",
    "name": "my-agent-gateway",
    "main": "./src/worker.ts", /* block comment */
    "compatibility_date": "2026-02-15",
    "compatibility_flags": ["nodejs_compat",],
    "durable_objects": {
      "bindings": [
        { "name": "MY_COUNTER", "class_name": "Counter" },
        { "name": "ROOMS", "class_name": "ChatRoom", },
      ],
    },
    "vars": {
      "API_BASE": "https://api.example.com/v1",
      "MAX_TURNS": 12,
      "DEBUG": true,
    },
  }`
  expect(parseWranglerConfig(jsonc, 'wrangler.jsonc')).toEqual({
    main: './src/worker.ts',
    compatibilityDate: '2026-02-15',
    compatibilityFlags: ['nodejs_compat'],
    classes: [
      { binding: 'MY_COUNTER', className: 'Counter' },
      { binding: 'ROOMS', className: 'ChatRoom' },
    ],
    env: {
      API_BASE: 'https://api.example.com/v1',
      MAX_TURNS: '12',
      DEBUG: 'true',
    },
  })
  expect(() => parseWranglerConfig('{ bad json')).toThrow('invalid JSON/JSONC')
})

test('renderWorkerdConfig generates valid CapnProto for auto-discovered DOs, explicit bindings, default gateway, agent-loop, and stateless workers', () => {
  // 1. Default gateway DO with MCP enabled and live agent-loop service binding
  const defaultCfg = renderWorkerdConfig({
    scriptGuestPath: `${GUEST_GATEWAY_DIR}/worker.js`,
    storageGuestPath: '/state',
    classes: discoverDurableObjectClasses(DEFAULT_GATEWAY_WORKER),
    listenPort: 8787,
    egressPort: 8790,
    agentLoopPort: 8791,
    env: { MCP_ENABLED: '1' },
  })
  expect(defaultCfg).toContain(
    'using Workerd = import "/workerd/workerd.capnp";',
  )
  expect(defaultCfg).toContain(
    '(name = "worker.js", esModule = embed "worker.js")',
  )
  expect(defaultCfg).toContain('globalOutbound = "egress",')
  expect(defaultCfg).toContain('address = "127.0.0.1:8790",')
  expect(defaultCfg).toContain('http = (style = proxy),')
  expect(defaultCfg).toContain('(name = "do-storage", disk = (')
  expect(defaultCfg).toContain('path = "/state",')
  expect(defaultCfg).toContain('writable = true,')
  expect(defaultCfg).toContain('(name = "agent-loop", external = (')
  expect(defaultCfg).toContain('address = "127.0.0.1:8791",')
  expect(defaultCfg).toContain(
    '(className = "AgentGatewayDO", uniqueKey = "mirab-AgentGatewayDO", enableSql = true),',
  )
  expect(defaultCfg).toContain(
    'durableObjectStorage = (localDisk = "do-storage"),',
  )
  expect(defaultCfg).toContain(
    '(name = "AgentGatewayDO", durableObjectNamespace = "AgentGatewayDO"),',
  )
  expect(defaultCfg).toContain(
    '(name = "AGENT_GATEWAY_DO", durableObjectNamespace = "AgentGatewayDO"),',
  )
  expect(defaultCfg).toContain('(name = "AGENT_LOOP", service = "agent-loop"),')
  expect(defaultCfg).toContain('(name = "MCP_ENABLED", text = "1"),')
  expect(defaultCfg).toContain('address = "127.0.0.1:8787",')

  // 2. Explicit BINDING=ClassName deduplicates namespaces while emitting exact binding names
  const explicitCfg = renderWorkerdConfig({
    scriptGuestPath: 'custom.js',
    classes: ['PRIMARY=Counter', 'SECONDARY=Counter'],
  })
  expect(explicitCfg.match(/className = "Counter"/g)?.length).toBe(1)
  expect(explicitCfg).toContain(
    '(name = "PRIMARY", durableObjectNamespace = "Counter"),',
  )
  expect(explicitCfg).toContain(
    '(name = "SECONDARY", durableObjectNamespace = "Counter"),',
  )
  expect(explicitCfg).not.toContain('name = "COUNTER"')

  // 3. Stateless worker omits DO namespaces/storage but keeps globalOutbound = "egress"
  const statelessCfg = renderWorkerdConfig({
    scriptGuestPath: 'hello.js',
    classes: [],
  })
  expect(statelessCfg).toContain('globalOutbound = "egress",')
  expect(statelessCfg).not.toContain('durableObjectNamespaces')
  expect(statelessCfg).not.toContain('durableObjectStorage')
})

test('resolveWorkerBundle loads wrangler.jsonc + TypeScript script and keeps globalOutbound pinned to egress', async () => {
  const dir = await scratch('gateway-wrangler-')
  try {
    await writeFile(
      join(dir, 'worker.ts'),
      `import { DurableObject } from 'cloudflare:workers'
export class Counter extends DurableObject {
  async fetch(_req: Request): Promise<Response> {
    const n: number = 1
    return Response.json({ n })
  }
}
export default {
  async fetch(req: Request, env: { COUNTERS: DurableObjectNamespace }): Promise<Response> {
    return env.COUNTERS.get(env.COUNTERS.idFromName('a')).fetch(req)
  },
}
`,
    )
    await writeFile(
      join(dir, 'wrangler.jsonc'),
      `{
        // custom wrangler config
        "main": "worker.ts",
        "compatibility_date": "2026-03-01",
        "compatibility_flags": ["nodejs_compat"],
        "durable_objects": {
          "bindings": [{ "name": "COUNTERS", "class_name": "Counter" }]
        },
        "vars": { "STAGE": "local" }
      }`,
    )
    const bundle = resolveWorkerBundle({ script: join(dir, 'wrangler.jsonc') })
    expect(bundle.classes).toEqual([
      { binding: 'COUNTERS', className: 'Counter' },
    ])
    expect(bundle.env).toEqual({ STAGE: 'local' })
    expect(bundle.compatibilityDate).toBe('2026-03-01')
    expect(bundle.compatibilityFlags).toEqual(['nodejs_compat'])
    expect(bundle.source).not.toContain(': Promise<Response>')
    const capnp = renderWorkerdConfig({
      scriptGuestPath: `${GUEST_GATEWAY_DIR}/worker.js`,
      classes: bundle.classes,
      env: bundle.env,
      compatibilityDate: bundle.compatibilityDate,
      compatibilityFlags: bundle.compatibilityFlags,
    })
    expect(capnp).toContain('globalOutbound = "egress",')
    expect(capnp).toContain('compatibilityFlags = ["nodejs_compat"],')
    expect(capnp).toContain(
      '(name = "COUNTERS", durableObjectNamespace = "Counter"),',
    )
    expect(capnp).toContain('(name = "STAGE", text = "local"),')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveContainedPath enforces project containment for untrusted manifest paths', () => {
  const root = resolve('.tmp/contained-project')
  expect(resolveContainedPath(root, '.mirab/state', 'worker.storage')).toBe(
    join(root, '.mirab', 'state'),
  )
  expect(resolveContainedPath(root, 'agent/worker.js', 'worker.script')).toBe(
    join(root, 'agent', 'worker.js'),
  )
  expect(() =>
    resolveContainedPath(root, '/etc/passwd', 'worker.storage'),
  ).toThrow('must be relative')
  expect(() =>
    resolveContainedPath(root, '../outside', 'worker.storage'),
  ).toThrow('escapes the project directory')
  expect(() => resolveContainedPath(root, '.', 'worker.storage')).toThrow(
    'escapes the project directory',
  )
})

/** Bridge a TCP server port as a mock `Isolation.connectGuest` Channel. */
function tcpBackedConnectGuest(backendPort: number) {
  return async (_vsockPort: number): Promise<Channel> =>
    new Promise<Channel>((resolveCh, rejectCh) => {
      const sock = createConnection(backendPort, '127.0.0.1')
      let dataCb: (chunk: Buffer) => void = () => {}
      let closeCb: (err?: Error) => void = () => {}
      let connected = false
      const ch: Channel = {
        write: (data) => void sock.write(data),
        onData: (cb) => {
          dataCb = cb
        },
        onClose: (cb) => {
          closeCb = cb
        },
        close: () => sock.destroy(),
      }
      sock.once('connect', () => {
        connected = true
        resolveCh(ch)
      })
      sock.on('data', (chunk) => dataCb(chunk))
      sock.on('error', (err) => (connected ? closeCb(err) : rejectCh(err)))
      sock.on('close', () => {
        if (connected) closeCb()
      })
    })
}

test('startFrontDoor proxies HTTP/1.1 requests and WebSocket frames over connectGuest', async () => {
  // Backend server inside the "guest" handling both HTTP and WebSocket upgrades.
  const backend = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === '/health') {
        return Response.json({ ok: true, service: 'mirab-agent-gateway' })
      }
      if (url.pathname === '/channel') {
        if (server.upgrade(req)) return undefined
        return new Response('upgrade required', { status: 426 })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      message(ws, msg) {
        ws.send(`echo:${String(msg)}`)
      },
    },
  })

  const door = await startFrontDoor(
    { connectGuest: tcpBackedConnectGuest(backend.port!) },
    { host: '127.0.0.1', port: 0 },
  )

  try {
    // 1. Plain HTTP/1.1 JSON request
    const res = await fetch(`${door.url}/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      service: 'mirab-agent-gateway',
    })

    // 2. WebSocket upgrade + bidirectional frames through the same TCP front door
    const wsUrl = door.url.replace(/^http:/, 'ws:') + '/channel'
    const reply = await new Promise<string>((resolveMsg, rejectMsg) => {
      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        ws.close()
        rejectMsg(new Error('WebSocket echo timed out'))
      }, 5_000)
      ws.addEventListener('open', () => ws.send('hello-vsock'))
      ws.addEventListener('message', (ev) => {
        clearTimeout(timer)
        ws.close()
        resolveMsg(String(ev.data))
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        rejectMsg(new Error('WebSocket error'))
      })
    })
    expect(reply).toBe('echo:hello-vsock')
  } finally {
    await door.close()
    backend.stop(true)
  }
})

test('startFrontDoor returns 502 Bad Gateway when connectGuest fails', async () => {
  const door = await startFrontDoor(
    {
      connectGuest: async () => {
        throw new Error('vsock refused')
      },
    },
    { host: '127.0.0.1', port: 0 },
  )
  try {
    const res = await fetch(`${door.url}/health`)
    expect(res.status).toBe(502)
    expect(await res.text()).toBe('502 Bad Gateway\n')
  } finally {
    await door.close()
  }
})

test('attachWorkerdGateway uploads files, waits for readiness, and sends SIGTERM on stop', async () => {
  // Tiny local TCP server acting as guest workerd answering HEAD /health.
  const fakeWorkerd = createServer((sock) => {
    sock.once('data', () => {
      sock.end(
        'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      )
    })
  })
  await new Promise<void>((r) => fakeWorkerd.listen(0, '127.0.0.1', r))
  const fakePort = (fakeWorkerd.address() as AddressInfo).port

  const uploaded = new Map<string, string>()
  const execCalls: string[][] = []
  let supervisorAborted = false

  const mockIso: Isolation = {
    level: 'vm',
    backend: 'vz',
    label: 'mock-vm',
    guestPath: (p) => p,
    async put(path, content) {
      uploaded.set(
        path,
        typeof content === 'string'
          ? content
          : Buffer.from(content).toString('utf8'),
      )
    },
    async exec(argv, opts) {
      execCalls.push(argv)
      const cmd = argv.join(' ')
      if (cmd.includes('workerd serve')) {
        return new Promise<number>((done) => {
          opts.signal.addEventListener(
            'abort',
            () => {
              supervisorAborted = true
              done(130)
            },
            { once: true },
          )
        })
      }
      return 0
    },
    connectGuest: tcpBackedConnectGuest(fakePort),
    async close() {},
  }

  try {
    const attached = await attachWorkerdGateway(mockIso, { mcp: true })
    expect(uploaded.has(`${GUEST_GATEWAY_DIR}/worker.js`)).toBe(true)
    expect(uploaded.has(`${GUEST_GATEWAY_DIR}/config.capnp`)).toBe(true)
    expect(uploaded.get(`${GUEST_GATEWAY_DIR}/config.capnp`)).toContain(
      '(name = "MCP_ENABLED", text = "1")',
    )
    expect(attached.classes).toEqual([
      { binding: 'AgentGatewayDO', className: 'AgentGatewayDO' },
      { binding: 'AGENT_GATEWAY_DO', className: 'AgentGatewayDO' },
    ])

    await attached.stop()
    expect(supervisorAborted).toBe(true)
    // Verify graceful SIGTERM command ran before aborting supervisor.
    expect(
      execCalls.some((argv) => argv.join(' ').includes('kill -TERM "$pid"')),
    ).toBe(true)
  } finally {
    await new Promise<void>((r) => fakeWorkerd.close(() => r()))
  }
})

test('attachWorkerdGateway fails fast with logs when workerd exits early', async () => {
  const mockIso: Isolation = {
    level: 'vm',
    backend: 'vz',
    label: 'mock-vm',
    guestPath: (p) => p,
    async put() {},
    async exec(argv, opts) {
      if (argv.join(' ').includes('workerd serve')) {
        await opts.onLine('syntax error in worker.js: unexpected token')
        return 1
      }
      return 0
    },
    async connectGuest() {
      throw new Error('not listening')
    },
    async close() {},
  }

  await expect(
    attachWorkerdGateway(mockIso, { readyTimeoutMs: 2_000 }),
  ).rejects.toThrow('syntax error in worker.js: unexpected token')
})

test('agentSchema and manifestSchema validate worker config and keep manifests without worker unchanged', async () => {
  const base = {
    name: 'gg.addis.agent.ops',
    model: 'anthropic/claude-sonnet-5-5',
  }
  const validWorker = {
    script: 'agent/worker.js',
    storage: '.mirab/state',
    port: 8788,
    classes: ['AGENT_GATEWAY_DO=AgentGatewayDO'],
    mcp: true,
  }
  expect(defineAgent({ ...base, worker: validWorker }).worker).toEqual(
    validWorker,
  )

  for (const bad of [
    { port: -1 },
    { port: 65536 },
    { port: 87.5 },
    { script: '' },
    { storage: '' },
    { classes: [''] },
    { unknownKey: true },
  ]) {
    expect(() => defineAgent({ ...base, worker: bad } as never)).toThrow()
  }

  // Round-trip through loadManifest and parseManifest
  const root = await scratch('worker-manifest-')
  try {
    await mkdir(join(root, 'agent'), { recursive: true })
    await writeFile(
      join(root, 'agent/agent.ts'),
      `import { defineAgent } from 'mirab'
export default defineAgent({
  name: 'gg.addis.agent.ops',
  model: 'anthropic/claude-sonnet-5-5',
  worker: ${JSON.stringify(validWorker)},
})
`,
    )
    const { manifest } = await loadManifest(root)
    expect(manifest.worker).toEqual(validWorker)
    expect(parseManifest(JSON.parse(JSON.stringify(manifest)), 'json')).toEqual(
      manifest,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CLI registers mirab gateway and mirab dev gateway flags', () => {
  const gwHelp = spawnSync(
    process.execPath,
    ['run', resolve('src/mirab.ts'), 'gateway', '--help'],
    { encoding: 'utf8' },
  )
  expect(gwHelp.status).toBe(0)
  for (const flag of [
    '--storage <dir>',
    '--port <port>',
    '--host <addr>',
    '--class <spec>',
    '--allow <host>',
    '--mcp',
    '--project <dir>',
  ]) {
    expect(gwHelp.stdout).toContain(flag)
  }

  const devHelp = spawnSync(
    process.execPath,
    ['run', resolve('src/mirab.ts'), 'dev', '--help'],
    { encoding: 'utf8' },
  )
  expect(devHelp.status).toBe(0)
  for (const flag of [
    '--no-gateway',
    '--port <port>',
    '--storage <dir>',
    '--mcp',
  ]) {
    expect(devHelp.stdout).toContain(flag)
  }
})
