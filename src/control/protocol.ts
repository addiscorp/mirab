// `mirab control`: the versioned machine interface to mirab, one JSON object
// per line on stdin and stdout. This file is its only definition. The JSON
// Schema (protocol/control.v1.json) and the Rust client's types
// (crates/mirab/src/protocol.rs) are generated from it by
// scripts/control-schema.ts, and CI fails if either differs.
//
// A change a client written against this version couldn't read bumps
// CONTROL_PROTOCOL. A new optional field doesn't.
import { z } from 'zod'
import { agentSchema } from '../agent/define'
import { manifestSchema } from '../agent/manifest'

export const CONTROL_PROTOCOL = 1

const Manifest = manifestSchema.meta({ id: 'Manifest' })

const Pending = z
  .object({
    domains: z.array(z.string()),
    packages: z.array(z.string()),
    gateway: agentSchema.shape.gateway,
  })
  .meta({
    id: 'PendingReach',
    description:
      'What the agent asks for beyond what the person approved. Only `mirab manifest approve`, in their terminal, approves it.',
  })

const Session = z
  .object({
    session: z.string(),
    /** The agent's harar name. */
    agent: z.string(),
    /** The person's member name in the session's channel. */
    person: z.string(),
    channel: z.string(),
    zone: z.string(),
    project: z.string(),
  })
  .meta({ id: 'SessionInfo' })

const Message = z
  .object({
    id: z.string(),
    from: z.string(),
    at: z.string(),
    text: z.string(),
    note: z.boolean().optional(),
    answers: z.string().optional(),
  })
  .meta({ id: 'ChannelMessage' })

const SyncEntry = z
  .object({
    path: z.string(),
    reason: z.string(),
    saved: z.string().optional(),
  })
  .meta({ id: 'SyncEntry' })

const Recovery = z
  .object({ directory: z.string(), note: z.string() })
  .meta({ id: 'Recovery' })

const Sync = z
  .object({
    written: z.array(z.string()),
    deleted: z.array(z.string()),
    conflicts: z.array(SyncEntry),
    held: z.array(SyncEntry),
    rejected: z.array(SyncEntry),
    recovery: Recovery.optional(),
  })
  .meta({ id: 'SyncSummary' })

const RequestKey = z
  .object({
    header: z.string(),
    secret: z.string(),
    approved: z.string().optional(),
  })
  .meta({ id: 'HeldRequestKey' })

const heldFields = {
  id: z.string(),
  agent: z.string(),
  at: z.string(),
  host: z.string(),
  method: z.string(),
  target: z.string(),
  /** [name, value, ...]; a key appears only as its placeholder. */
  headers: z.array(z.string()),
  /** The body, base64. */
  body: z.string(),
  /** Each header carrying a placeholder, by secret name; never a value. */
  keys: z.array(RequestKey),
  /** What a yes binds to. */
  hash: z.string(),
  rule: z.string().optional(),
  approval: z.string().optional(),
}

const Held = z.object(heldFields).meta({ id: 'HeldRequest' })

const HeldStatus = z
  .enum(['held', 'approved', 'declined', 'sent', 'expired'])
  .meta({ id: 'HeldStatus' })

const HeldEntry = z
  .object({ ...heldFields, status: HeldStatus })
  .meta({ id: 'HeldRequestEntry' })

const Decision = z.enum(['yes', 'no']).meta({ id: 'Decision' })

const Spawned = z
  .object({
    session: z.string(),
    agent: z.string(),
    state: z.string(),
    tool: z.string().optional(),
    last_activity: z.string(),
    cwd: z.string(),
    started: z.string(),
  })
  .meta({ id: 'SpawnedSession' })

const Empty = z.object({})

const TaskRequest = z
  .object({
    at: z.string(),
    /** `connect` (a tunnel to a host), `route` (the model route), or what else it was. */
    kind: z.string(),
    /** The host, or the route and path. */
    target: z.string(),
    /** The station passed it on. Anything else was refused. */
    allowed: z.boolean(),
    /** The station's own word for what happened. */
    result: z.string(),
  })
  .meta({ id: 'TaskRequest' })

const TaskEndReason = z
  .enum(['exited', 'stopped', 'timeout', 'output_limit', 'failed'])
  .meta({ id: 'TaskEndReason' })

const GuestEntry = z
  .object({
    /** Path relative to the root, `/`-separated. */
    p: z.string(),
    /** `f` regular file, `d` directory, `l` symlink. */
    k: z.enum(['f', 'd', 'l']),
    /** Permission bits (0 for symlinks). */
    m: z.number().int(),
    s: z.number().int().optional(),
    /** sha256 hex of the content (files). */
    h: z.string().optional(),
    /** Link target (symlinks). */
    t: z.string().optional(),
  })
  .meta({ id: 'GuestEntry' })

const availabilityFields = {
  available: z.boolean(),
  /** `vz` on macOS, `firecracker` on Linux. */
  backend: z.string(),
}

/** Every operation: what it takes and what it answers. */
export const operations = {
  hello: {
    params: z.object({ protocol: z.number().int() }),
    result: z.object({ protocol: z.number().int(), version: z.string() }),
  },
  /** Whether a VM can boot here now. Downloads nothing. `image_missing`
   *  for the published image means `prepare` fetches it. */
  availability: {
    params: Empty,
    result: z.object({
      ...availabilityFields,
      reason: z
        .enum(['not_configured', 'image_missing', 'backend_unavailable'])
        .optional(),
      detail: z.string().optional(),
    }),
  },
  /** Fetches and verifies the latest mirab-guest image into the config
   *  directory when it is newer than the installed one, or none is installed
   *  (`prepare_progress` and `prepare_log` events while it downloads), then
   *  answers as `availability` does. With an image installed, it keeps that
   *  one when `latest` can't be reached, is older, or needs a newer mirab
   *  (a `prepare_log` line says why). `version` installs that mirab-guest
   *  version instead (a pin, or a rollback: it may be older).
   *
   *  The image is a base plus one layer per tool (`bun`, `claude`, `codex`),
   *  and only the files this machine lacks are downloaded: a new version
   *  that changes one tool downloads that tool's layer. `programs` names the
   *  tools to have (each brings the layers it requires; a name that is no
   *  layer is ignored): only their layers, and the base, are fetched. Layers
   *  already installed stay and move to the new version too. Default: every
   *  layer. Installing never touches a running VM, and a task can start
   *  while `prepare` runs: it uses the image installed until then. */
  prepare: {
    params: z.object({
      version: z.string().optional(),
      programs: z.array(z.string()).max(64).optional(),
    }),
    result: z.object({
      ...availabilityFields,
      /** `image_unavailable`: the image couldn't be fetched or was refused
       *  (offline, not published, a manifest whose signature doesn't verify,
       *  a sha256 that isn't the manifest's); `image_incompatible`: the
       *  image asked for (or the newest for this mirab's guest protocol)
       *  needs a newer mirab, so update mirab rather than retry. `detail`
       *  says which. Nothing was installed. */
      reason: z
        .enum([
          'not_configured',
          'image_missing',
          'backend_unavailable',
          'image_unavailable',
          'image_incompatible',
        ])
        .optional(),
      detail: z.string().optional(),
    }),
  },
  /** What `prepare` (with the same `version` and `programs`) would install,
   *  before it downloads anything: reads the pointer and the signed manifest
   *  (a few KB), never an image file. */
  image_info: {
    params: z.object({
      version: z.string().optional(),
      programs: z.array(z.string()).max(64).optional(),
    }),
    result: z.object({
      /** The mirab-guest version `prepare` would install, or keep. */
      version: z.string(),
      /** This mirab can run it. */
      compatible: z.boolean(),
      /** Why not, or why `prepare` would keep the installed image. */
      detail: z.string().optional(),
      /** Compressed bytes `prepare` would download (only the files this
       *  machine lacks), and bytes on disk of everything it would have
       *  installed, for this machine. */
      download_bytes: z.number().int(),
      disk_bytes: z.number().int(),
      /** The base files and every tool layer of the version, each with its
       *  share: what one provider's layer costs before it is turned on. */
      files: z
        .array(
          z.object({
            /** `kernel`, `rootfs`, `vz`, `agent`, or a layer's name (`codex`). */
            name: z.string(),
            kind: z.enum(['base', 'layer']),
            /** A layer's tool version, and the layers it needs beside it. */
            version: z.string().optional(),
            requires: z.array(z.string()).optional(),
            /** `prepare` with the same `programs` would have it installed. */
            wanted: z.boolean(),
            /** It is on this machine already: nothing to download for it. */
            installed: z.boolean(),
            /** Its size as downloaded, and on disk. */
            size: z.number().int(),
            disk_bytes: z.number().int(),
            /** What `prepare` would download for it: `size`, or 0 when it is
             *  installed or not wanted. */
            download_bytes: z.number().int(),
          }),
        )
        .optional(),
      /** The version installed now, if any; `current`: it is this one. */
      installed: z.string().optional(),
      current: z.boolean(),
    }),
  },
  file_put: {
    params: z.object({
      session: z.string(),
      /** An absolute path in the guest. Under /workspace, it comes back to
       *  the project when the session stops, like anything the agent wrote. */
      path: z.string(),
      /** The bytes, base64; at most 32 MiB once decoded. */
      content: z.string(),
      mode: z.number().int().min(0).max(0o777).optional(),
    }),
    result: Empty,
  },
  file_get: {
    params: z.object({ session: z.string(), path: z.string() }),
    result: z.object({ content: z.string() }),
  },
  file_list: {
    params: z.object({ session: z.string(), root: z.string() }),
    result: z.object({ entries: z.array(GuestEntry) }),
  },
  manifest: {
    params: z.object({ project: z.string() }),
    result: z.object({ manifest: Manifest, pending: Pending.optional() }),
  },
  start: {
    params: z.object({ project: z.string() }),
    result: Session,
  },
  stop: {
    params: z.object({ session: z.string() }),
    result: z.object({ sync: Sync.optional() }),
  },
  sessions: {
    params: Empty,
    result: z.object({ sessions: z.array(Session) }),
  },
  send: {
    params: z.object({ session: z.string(), text: z.string() }),
    result: z.object({ message: z.string() }),
  },
  requests: {
    params: z.object({ session: z.string() }),
    result: z.object({ requests: z.array(HeldEntry) }),
  },
  decide: {
    params: z.object({
      session: z.string(),
      request: z.string(),
      decision: Decision,
      /** Required for a yes: the `hash` of the request the person was shown. */
      hash: z.string().optional(),
    }),
    result: Empty,
  },
  spawn: {
    params: z.object({
      /** The agent program, as `mirab spawn` takes it. Always runs in a VM. */
      agent: z.string(),
      args: z.array(z.string()),
      cwd: z.string(),
      name: z.string().optional(),
    }),
    result: z.object({ session: z.string() }),
  },
  spawned: {
    params: Empty,
    result: z.object({ sessions: z.array(Spawned) }),
  },
  spawn_send: {
    params: z.object({ session: z.string(), text: z.string() }),
    result: Empty,
  },
  task: {
    params: z.object({
      /** The program, by name on the guest image's PATH (`claude`). */
      program: z.string(),
      args: z.array(z.string()),
      /** A folder on the host, copied into the VM at /workspace: the only
       *  files the VM has. What the task changed comes back to it when the
       *  task ends by itself. */
      workspace: z.string(),
      /** Hosts the VM may reach through the station; everything else is refused. */
      domains: z.array(z.string()),
      /** The model route whose credential the station adds on the way out. */
      route: z.enum(['claude']).optional(),
      /** Extra environment for the program. Never a secret: see secret_env. */
      env: z.record(z.string(), z.string()).optional(),
      /** The program's own sign-in, written into this VM at launch and gone
       *  with it: absolute guest paths outside /workspace. Never in an event
       *  or log; scrubbed from the program's output. */
      secret_files: z
        .array(
          z.object({
            path: z.string(),
            content: z.string(),
            mode: z.number().int().optional(),
          }),
        )
        .max(8)
        .optional(),
      /** Like secret_files, as environment variables for the program. */
      secret_env: z.record(z.string(), z.string()).optional(),
      timeout_ms: z.number().int().min(1000).max(3_600_000),
      max_output_bytes: z
        .number()
        .int()
        .min(1024)
        .max(64 * 1024 * 1024),
      max_sync_bytes: z
        .number()
        .int()
        .min(0)
        .max(2 * 1024 * 1024 * 1024),
    }),
    result: z.object({
      session: z.string(),
      /** The VM helper's process id on the host. */
      pid: z.number().int().optional(),
    }),
  },
  task_stop: {
    params: z.object({ session: z.string() }),
    result: Empty,
  },
  spawn_stop: {
    params: z.object({
      session: z.string(),
      grace_ms: z.number().int().min(0).max(60_000).optional(),
    }),
    result: z.object({
      code: z.number().int().optional(),
      recovery: Recovery.optional(),
    }),
  },
} as const

export type Operation = keyof typeof operations

const event = <T extends string, S extends z.ZodRawShape>(name: T, shape: S) =>
  z.object({ event: z.literal(name), ...shape })

/** What mirab says without being asked. What came from a VM is untrusted. */
export const eventSchema = z
  .discriminatedUnion('event', [
    event('message', { session: z.string(), message: Message }),
    /** A call waiting for a person. Answer it with `decide`. */
    event('held', { session: z.string(), request: Held }),
    /** The approver was asked: the yes happens on the person's device. */
    event('asked', {
      session: z.string(),
      request: z.string(),
      approval: z.string(),
    }),
    event('decided', {
      session: z.string(),
      request: z.string(),
      decision: Decision,
      by: z.string(),
    }),
    event('sent', {
      session: z.string(),
      request: z.string(),
      /** The host's status, or why it couldn't be sent. */
      status: z.union([z.number().int(), z.string()]),
      /** The answer's start, every key put back to its placeholder. */
      body: z.string().optional(),
    }),
    event('denied', {
      session: z.string(),
      host: z.string(),
      method: z.string(),
      target: z.string(),
      rule: z.string(),
    }),
    /** What the session's VM or station said, for a log. */
    event('log', { session: z.string(), line: z.string() }),
    /** The agent's process ended; the session is stopping. */
    event('exited', { session: z.string(), code: z.number().int() }),
    event('spawn_state', {
      session: z.string(),
      agent: z.string(),
      state: z.enum([
        'busy',
        'idle',
        'tool_start',
        'tool_end',
        'waiting',
        'message',
      ]),
      tool: z.string().optional(),
      text: z.string().optional(),
      ts: z.string(),
    }),
    /** A line a task's program printed. */
    event('task_output', { session: z.string(), line: z.string() }),
    /** A request the station decided for a task's VM, from its audit log. */
    event('task_request', { session: z.string(), request: TaskRequest }),
    /** A task ended, and its VM is gone. */
    event('task_exited', {
      session: z.string(),
      reason: TaskEndReason,
      code: z.number().int().optional(),
      /** What it changed, now in its workspace folder (only for `exited`). */
      sync: Sync.optional(),
      note: z.string().optional(),
    }),
    /** How far `prepare`'s download is, in compressed bytes: at most once
     *  per whole percent of each file. Belongs to no session. */
    event('prepare_progress', {
      /** `kernel`, `rootfs`, `vz` (macOS), `agent` (Apple silicon), or a
       *  tool layer's name (`codex`). */
      file: z.string(),
      done: z.number().int(),
      total: z.number().int(),
      /** Over every file being downloaded (a file already installed isn't). */
      image_done: z.number().int(),
      image_total: z.number().int(),
    }),
    /** What `prepare` is doing, for a log. Belongs to no session. */
    event('prepare_log', { line: z.string() }),
    event('spawn_exited', {
      session: z.string(),
      code: z.number().int().optional(),
      recovery: Recovery.optional(),
    }),
  ])
  .meta({ id: 'Event' })

export type ControlEvent = z.infer<typeof eventSchema>

export const ERROR_CODES = [
  /** The line wasn't a request this version knows. */
  'bad_request',
  /** The client speaks another protocol version. */
  'unsupported_protocol',
  /** `hello` hasn't been answered yet. */
  'not_ready',
  'no_session',
  'no_request',
  /** The request isn't waiting for an answer any more. */
  'not_waiting',
  /** The hash isn't the one of the request as it is held. */
  'hash_mismatch',
  /** mirab tried and couldn't; the message says why. */
  'failed',
] as const

export const errorSchema = z
  .object({ code: z.enum(ERROR_CODES), message: z.string() })
  .meta({ id: 'ControlError' })

export type ControlErrorCode = (typeof ERROR_CODES)[number]

export class ControlError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** The whole protocol as one JSON Schema document. */
export function protocolSchema() {
  const shapes = Object.fromEntries(
    Object.entries(operations).map(([name, op]) => [
      name,
      z.object({ params: op.params, result: op.result }),
    ]),
  )
  const schema = z.toJSONSchema(
    z.object({
      operations: z.object(shapes),
      event: eventSchema,
      error: errorSchema,
    }),
    { io: 'output', unrepresentable: 'any', reused: 'inline' },
  )
  return {
    title: 'mirab control protocol',
    protocol: CONTROL_PROTOCOL,
    ...schema,
  }
}
