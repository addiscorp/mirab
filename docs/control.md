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
| `hello`, `availability`, `image_info`, `prepare` | Protocol check; whether VMs can run here, with a typed reason; what the VM image is and its sizes; fetching it ahead of the first VM (below) |
| `manifest` | The agent in a project, read in a VM, and what waits for approval |
| `start`, `stop`, `sessions`, `send` | Agent sessions, as `mirab dev` runs them |
| `requests`, `decide` | What the gateway holds, and a person's answer |
| `file_put`, `file_get`, `file_list` | Files in a session's guest |
| `spawn`, `spawned`, `spawn_send`, `spawn_stop` | Terminal agents as sub-agents, always in a VM |
| `task`, `task_stop` | One command, run to its end in a VM of its own (below) |

## Before the first VM: `availability` and `prepare`

A VM boots the published guest image, mirab-guest (kernel and rootfs, and on
a Mac the `mirab-vz` helper, unless mirab ships its own in `libexec/`, as the
macOS archives do): a rolling release with a `latest` version, signed, and
fetched into `<config dir>/vm` (docs/VM.md, "Published images"). VM starts use
the installed image offline. `availability` says whether a VM can boot now,
and downloads nothing:

```json
{"id":2,"op":"availability","params":{}}
{"id":2,"ok":true,"result":{"available":false,"backend":"firecracker","reason":"image_missing","detail":"no VM image this mirab can run (linux-x64) is in /home/me/.mirab/vm yet; prepare fetches and verifies the latest mirab-guest"}}
```

| `reason` | Means | `prepare` |
|---|---|---|
| `image_missing` | No published image this mirab can run is installed (or a kernel or rootfs `isolation.json` names is missing) | fetches the latest |
| `backend_unavailable` | No hypervisor (macOS), or no Firecracker, mke2fs or writable `/dev/kvm` (Linux) | can't help |
| `not_configured` | No image is published for this platform, and `isolation.json` names none | can't help |

`prepare` reads mirab-guest's `latest`, and when it is newer than the
installed image (or none is installed) fetches it: it verifies both the
manifest's post-quantum signatures (LMS and ML-DSA-87, docs/VM.md "Signing
mirab-guest") with the keys in mirab's source before reading it, checks the manifest's guest protocol and minimum mirab, then every file
it downloads against the manifest (sha256, as downloaded and unpacked) before
it installs anything. Then it answers as `availability` does, or with
`image_unavailable` when nothing usable could be fetched (`detail` says why:
offline, refused signature, a file that isn't the manifest's; nothing was
installed). With an image installed it never fails for the update: it keeps
that image and says why in a `prepare_log` line when `latest` can't be
reached, is older than the installed one (a downgrade is never taken from
`latest`), or needs a newer mirab or another guest protocol. On a platform
with no published image it fetches nothing and answers as `availability`
does (`not_configured`, or available with a hand-built image).

**The image is a base plus one layer per tool** (docs/VM.md): the kernel and
base rootfs (about 135 MiB to download), and `bun` (44 MiB), `claude`
(156 MiB) and `codex` (135 MiB, requires `bun`), each a file of its own.
`prepare` downloads only the files this machine lacks, by sha256:

- a new mirab-guest that changes one tool downloads that tool's layer and
  nothing else (a new Codex: the codex layer, 135 MiB, not 470);
- `{"op":"prepare","params":{"programs":["codex"]}}` fetches the base and the
  layers `codex` needs (`codex`, `bun`), not `claude`. Call it again with
  `["claude"]` when that provider is turned on: one layer downloads.
  `programs` are tool names; each brings the layers it requires, and a name
  that is no layer (`sh`) is ignored. Without `programs`, every layer;
- layers already installed always stay and move to the new version with the
  rest, whatever `programs` says: an update never takes a tool away. So an
  update check can pass the providers that are on, or nothing at all.

**It never touches a running VM, and tasks need not wait for it.** Each
version's files are installed under their own sha256 and one record
(`vm/guest.json`) is switched with a single rename at the end; a VM that is
running keeps the files it started with, and a `task` that starts while
`prepare` downloads boots the image installed until then, at once. The next
VM start after the switch gets the new version. There is no need to hold
tasks back during an update, or to stop them first.

Each `prepare` also reads every installed file again and checks its sha256
(about 8 s on an Intel iMac); one that changed on disk is said in a
`prepare_log` line and fetched again. A VM start does not: it trusts an
installed file by its size, as before.

A mirab from before the layers (guest protocol 2) can share the config
directory: it keeps its own record (`vm/image.json`) and flat files, which
this mirab never writes, so an app rolled back to it keeps starting VMs and
preparing (docs/VM.md).

A `task` whose `program` is a layer of the installed image that isn't on
this machine yet (`codex` after `prepare` with `["claude"]`) fetches that
layer first, as part of its start (`image_unavailable` reasons apply:
offline is a failed start). Call `prepare` with the program first to keep
that out of the task's start.

Call it before the first `task`, so the download (about 470 MiB with every
layer) doesn't run inside the task's start, and whenever you want the newest
image (at startup, or on a schedule): an image that is already latest, with
every layer asked for, costs one small request (its protocol's
`latest.json`) and no events. `{"op":"prepare","params":{"version":"v2026-12-02-1796225574"}}`
installs that version instead: a pin, or a rollback (it may be older than
the installed one). `reason` is `image_incompatible`, not
`image_unavailable`, when the image asked for needs a newer mirab: update
mirab rather than retry.

`image_info` (`params`: optional `version` and `programs`, as `prepare`
takes them) says what `prepare` would install before anything is
downloaded: it reads the pointer and the signed manifest (a few KB) and
answers `version`, `compatible` (and `detail` when not, or when `prepare`
would keep the installed image), `download_bytes` (only the files this
machine lacks) and `disk_bytes` for this machine, `installed` and `current`
(the installed version is this one and nothing is left to download). A mirab
without it answers `bad_request`.

`files` lists the base files and every layer of the version, each with its
share, so a settings screen can say what one provider costs before it is
turned on:

```json
{"id":4,"op":"image_info","params":{"programs":["codex"]}}
{"id":4,"ok":true,"result":{"version":"v2026-12-03-1796300000","compatible":true,
  "download_bytes":141606912,"disk_bytes":3411500000,"installed":"v2026-12-02-1796265078","current":false,
  "files":[
    {"name":"kernel","kind":"base","wanted":true,"installed":true,"size":3910695,"disk_bytes":3965952,"download_bytes":0},
    {"name":"rootfs","kind":"base","wanted":true,"installed":true,"size":137958062,"disk_bytes":3221225472,"download_bytes":0},
    {"name":"bun","kind":"layer","version":"1.4.5","requires":[],"wanted":true,"installed":true,"size":46301184,"disk_bytes":46301184,"download_bytes":0},
    {"name":"claude","kind":"layer","version":"2.1.331","requires":[],"wanted":true,"installed":true,"size":163987456,"disk_bytes":163987456,"download_bytes":0},
    {"name":"codex","kind":"layer","version":"0.174.0","requires":["bun"],"wanted":true,"installed":false,"size":141606912,"disk_bytes":141606912,"download_bytes":141606912}]}}
```

(`wanted`: `prepare` with the same `programs` would have it installed, which
includes every layer installed already. `disk_bytes` for the rootfs is the
image's size; it is installed sparse and takes about 430 MB.) With an image
installed and `latest` out of reach, it answers from the installed record,
offline.

- **One download.** Every `prepare`, and every VM start (`task`, `start`,
  `mirab spawn --vm`), shares one download: in one `mirab control` process,
  and across processes on the same config dir (a lock file in
  `<config dir>/vm`; the others wait and then find it installed). A second
  `prepare` while one runs joins it and gets its events from that point on;
  events carry no request id, so one progress bar is enough.
- **Leaving cancels it.** When the client closes stdin (it quit, or was sent
  SIGTERM), a download only it wanted stops (begun by its `prepare`, or by
  the VM start of its `task`, `start` or `manifest`) and its partial files
  are removed. A download that sends no bytes for 60 s fails with
  `image_unavailable`; a slow one that keeps sending is never cut off. Partial files a killed process left are removed by the
  next download.
- **`image_unavailable` that says the image "needs mirab X or newer" or
  speaks another protocol** with nothing installed: update mirab.
- **A mirab older than 0.2.3** answers `prepare` with `bad_request` ("no
  operation prepare").

```json
{"id":3,"op":"prepare","params":{}}
{"event":"prepare_log","line":"downloading the VM image mirab-guest v2026-12-03-1796300000 (linux-x64): codex (135 MB); 4 files already installed, into /home/me/.mirab/vm"}
{"event":"prepare_progress","file":"codex","done":1416069,"total":141606912,"image_done":1416069,"image_total":141606912}
{"event":"prepare_progress","file":"codex","done":141606912,"total":141606912,"image_done":141606912,"image_total":141606912}
{"event":"prepare_log","line":"VM image mirab-guest v2026-12-03-1796300000 verified and installed"}
{"id":3,"ok":true,"result":{"available":true,"backend":"firecracker"}}
```

`prepare_progress` counts compressed bytes (what crosses the network), at
most once per whole percent of each file; `image_done` / `image_total` cover
every file being downloaded (files already installed aren't counted), for
one bar. `file` is `kernel`, `rootfs`, `vz`, `agent`, or a layer's name
(`bun`, `claude`, `codex`).
`done` never passes `total`: a file longer than the manifest says is refused
at its first extra byte. Neither event belongs to a session, and both come
before the answer.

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
  A refusal is only that: no person watches a task, so it is not an ask in
  `mirab escalations` (unlike `mirab spawn --vm` and `mirab dev`). To let a
  task reach a host, the caller lists it in `domains`.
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
