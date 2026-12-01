# `mirab control`: the machine interface

`mirab control` lets a program run agents. It reads one JSON object per line
on stdin and writes one per line on stdout. The Rust client (`crates/mirab`,
`mirab` on crates.io) is built on it; any language can speak it.

## One definition

`src/control/protocol.ts` is the only definition. `bun
scripts/control-schema.ts` generates `protocol/control.v1.json` (JSON Schema)
and `crates/mirab/src/protocol.rs` from it, and `--check`, in CI, fails if
either differs or if the crate's version isn't `package.json`'s.

A change an existing client couldn't read bumps `CONTROL_PROTOCOL`. A new
optional field doesn't.

## Frames

```json
{"id":1,"op":"hello","params":{"protocol":1}}
{"id":1,"ok":true,"result":{"protocol":1,"version":"0.2.2"}}
{"id":2,"ok":false,"error":{"code":"no_session","message":"no session s_x"}}
{"event":"held","session":"s_ab12","request":{"id":"r_…","hash":"…"}}
```

`hello` comes first. Requests may overlap, and answers may come back in any
order. A frame with `event` is something mirab says unprompted.

| Operations | |
|---|---|
| `hello`, `availability` | Protocol check; whether VMs can run here, with a typed reason |
| `manifest` | The agent in a project, read in a VM, and what waits for approval |
| `start`, `stop`, `sessions`, `send` | Agent sessions, as `mirab dev` runs them |
| `requests`, `decide` | What the gateway holds, and a person's answer |
| `file_put`, `file_get`, `file_list` | Files in a session's guest |
| `spawn`, `spawned`, `spawn_send`, `spawn_stop` | Terminal agents as sub-agents, always in a VM |
| `task`, `task_stop` | One command, run to its end in a VM of its own (below) |

## A contained task

`task` runs one command to its end in a new VM and destroys the VM after,
for a program that hands a job to a terminal agent and wants it contained:

```json
{"id":3,"op":"task","params":{"program":"claude","args":["-p","Summarise notes.md"],
 "workspace":"/path/to/a/staging/folder","domains":[],"route":"claude",
 "timeout_ms":300000,"max_output_bytes":4194304,"max_sync_bytes":8388608}}
{"id":3,"ok":true,"result":{"session":"t_ab12cd34ef56","pid":4242}}
{"event":"task_request","session":"t_…","request":{"at":"…","kind":"route","target":"claude/v1/messages","allowed":true,"result":"200"}}
{"event":"task_request","session":"t_…","request":{"at":"…","kind":"connect","target":"example.com","allowed":false,"result":"not on the whitelist; …"}}
{"event":"task_output","session":"t_…","line":"…"}
{"event":"task_exited","session":"t_…","reason":"exited","code":0,"sync":{"written":["notes.md"],…}}
```

- **Files.** The VM gets a copy of `workspace` at `/workspace` and nothing
  else of the host's. The folder is not written while the task runs. When the
  task ends by itself, what it changed comes back to that folder (the same
  three-way sync as `mirab spawn --vm`), unless it is more than
  `max_sync_bytes`. The caller decides what to do with it from there.
- **Network.** No network device. The station lets the VM reach `domains`
  (exact hosts, TLS on 443) and the one `route`, whose credential it adds
  from harar on the way out. Everything else is refused, and each decision is
  a `task_request` event, read from the station's own audit lines.
  `allowed` is true only for a result this version knows as passed on.
- **Ending.** `task_stop`, the time limit and the output limit all end the VM
  from the host (the helper process is killed, so everything in the guest
  goes with it), and then nothing comes back. `reason` says which.
- **The program's own sign-in** (`secret_files`, `secret_env`), for a
  subscription CLI that must hold the person's credential. Files are written
  into this VM at launch, at absolute guest paths outside `/workspace` (so
  they never sync back), mode 0600 or less. Variables go to the program's
  environment, under the station's proxy variables, which are set last. Both
  are gone with the VM. They never appear in an event, a log or an audit line,
  and their bytes are replaced with `[secret]` in every `task_output` line and
  in a failure's `note`. Prefer `route` when the station can add the
  credential instead: then the VM never holds it.

  ```json
  "secret_files":[{"path":"/root/.codex/auth.json","content":"{…}"}],
  "secret_env":{"CLAUDE_CODE_OAUTH_TOKEN":"…"}
  ```
- **The program** is a name on the guest image's PATH, never a host path.
  The published image has `claude`.

## What it keeps

- **No secret passes through,** except a task's own sign-in, which goes only
  into that task's VM (above). The station gets keys from harar. A held
  request names them by placeholder and secret name.
- **Approvals stay where they were.** A first `start` records the project's
  reach, as a first `mirab dev` does. Widening it is `mirab manifest approve`,
  in a person's terminal, and has no operation here.
- **A yes binds to bytes.** `decide` with `yes` needs the hash of the request
  the person was shown.
- **Only its own.** A client sees and controls the sessions it started, never
  another program's on the same machine.
- **Nothing outlives the client.** When stdin closes, for any reason, every VM
  it started is stopped and what the agents changed comes back as usual.
- **What comes from a VM is untrusted:** message text, log lines, and the
  bytes of a held request.

## A compiled mirab

`bun build --compile src/mirab.ts` gives one binary that starts agents, with
no Bun or source beside it. `crates/mirab/tests/live.rs` boots a VM from it
(`TEST_MIRAB_BINARY`). It still needs `mirab-vz` (macOS) or Firecracker
(Linux), a kernel and a rootfs, named in `isolation.json`.
