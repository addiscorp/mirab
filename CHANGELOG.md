# Changelog

What changed in each mirab release, written so that code using mirab can be
updated from this file alone. One `## X.Y.Z` section per base version: its
canaries (`X.Y.Z-canary-<sha>`) carry the section as it stands at their
commit, and promoting `X.Y.Z` to stable publishes it as the release notes
(`.github/workflows/promote.yml` refuses a missing or empty section).

Each section has up to five parts, and each entry names the CLI command,
library export (`mirab`, `mirab/runner`, `mirab/tools`), config key or file
involved:

- **Breaking**: what changed, who it affects, and the exact change to make,
  with before and after;
- **Changed**: behaviour that changed without breaking anything;
- **Added**;
- **Fixed**;
- **Upgrade notes**: the steps in order, and anything to re-run.

Every pull request that changes what mirab ships (`src/`, `guest-agent/`,
`scripts/`, `vz/`, `install.sh`, `types/`) adds its entry under the current
version; CI checks it (`scripts/changelog.ts check`), and the `no-changelog`
label skips the check for CI-only or docs-only changes. The version bump PR
opens the next section.

## 0.2.3

### Breaking

- **mirab-guest is signed post-quantum only: LMS (SHA-256/192) and
  ML-DSA-87, both required; guest protocol 4** (addiscorp/aps#29, Sami 3 Dec,
  following CNSA 2.0). Each manifest now has `manifest.json.sig.lms` (NIST
  SP 800-208, `LMS_SHA256_M24_H20` / `LMOTS_SHA256_N24_W4`) and
  `manifest.json.sig.mldsa87` (FIPS 204) beside it, and mirab verifies both,
  before reading any field, against the keys in its source
  (`src/isolation/guest-keys.ts`); there is no Ed25519 and no fallback. Who
  it affects, and what to do:
  - **Every installed image is fetched again, once.** Images installed under
    the Ed25519 key (any protocol-2 or protocol-3 image) are not used: the
    next `prepare`, or the first VM start with none installed, downloads the
    newest protocol-4 image. Nothing to do but let it download; offline,
    `--vm` reports `image_missing` until it has.
  - **Older mirabs are untouched.** Protocol-4 images have their own pointer,
    `mirab-guest/protocol-4/latest.json`; `protocol-2/latest.json` and
    `protocol-3/latest.json` stay on their last images.
  - **Library options renamed:** `publicKey` (a PEM string) is now
    `publicKeys` (`{ lms, mldsa87 }`, each the base64 of the raw key) on
    `ensureVmImage`, `prepareVm`, `guestImageInfo` and `installGuest`:
    ```diff
    -ensureVmImage({ configDir, publicKey: pem })
    +ensureVmImage({ configDir, publicKeys: { lms, mldsa87 } })
    ```
    `GUEST_PUBLIC_KEY`, `keyFingerprint`, `verifyGuestSignature` and
    `parseSignature` are gone; use `GUEST_PUBLIC_KEYS`,
    `guestKeyFingerprints`/`guestKeysId` and `verifyGuestSignatures`.
  - **`lib/release.json`** stamps `guest_keys` (`{ "lms", "mldsa87" }`, the
    sha256 of each raw public key) instead of `guest_key`. A stamp that still
    names `guest_key` is damaged and refuses every image.
  - **Code that pins the key** (an app embedding mirab, Ava) pins both
    `guest_keys` fingerprints where it pinned `guest_key`; code that fetches
    a manifest's signature itself fetches both files.
  The keys are made and kept only on our signing machine (`tools/pq-sign`,
  docs/VM.md "Signing mirab-guest"), never uploaded: no
  `MIRAB_GUEST_SIGNING_KEY` secret any more.

- **mirab-guest is a base plus one layer per tool; guest protocol 3**
  (APS 29 §1-2). The image's one rootfs became a base (`rootfs.ext4`:
  Ubuntu, Node, the guest agent, init; no agent CLI and no Bun) and one
  read-only squashfs layer each for `bun`, `claude` and `codex`, which the
  host attaches to every VM as its own read-only disk and the guest's init
  mounts at `/opt/tools/<name>` (docs/VM.md). Who it affects, and what to do:
  - **`<config dir>/vm` changed shape.** Installed files are in
    `vm/store/<sha256>/<name>` (read-only), and `vm/guest.json` names the
    ones in use. `vm/image.json` and the flat files stay a protocol-2
    mirab's own (and a hand build's): this mirab reads them and never writes
    them, so both can share a config dir, each updating its own image.
    Code that read `vm/vmlinux` or `vm/rootfs.ext4` directly should call
    `vmImagePaths(configDir)` (from `mirab`), which now reads the record and
    also returns `layers`. An image installed before this (one rootfs,
    protocol 2) keeps booting offline; the next `prepare` installs the
    layered one beside it, and the old one goes with the version after that
    unless a protocol-2 mirab has installed since.
  - **An `isolation.json` that names a `vm.rootfs` of its own** (not one
    mirab installed or built with `bun run vm:image`: those bring their
    layers however they are named), built from this version's
    `scripts/build-vm-guest.sh`, must also list the layers, or its VMs have
    no `bun`, `claude` or `codex`:
    ```diff
    -{ "vm": { "kernel": "<dir>/bzImage", "rootfs": "<dir>/rootfs.ext4" } }
    +{ "vm": { "kernel": "<dir>/bzImage", "rootfs": "<dir>/rootfs.ext4",
    +          "layers": [ { "name": "bun", "path": "<dir>/layers/bun.sqfs" },
    +                      { "name": "claude", "path": "<dir>/layers/claude.sqfs" },
    +                      { "name": "codex", "path": "<dir>/layers/codex.sqfs" } ] } }
    ```
    A kernel of your own needs `CONFIG_SQUASHFS`, `CONFIG_SQUASHFS_ZSTD`,
    `CONFIG_OVERLAY_FS` and `CONFIG_TMPFS_XATTR` (both of mirab's configs
    have them). A rootfs built before this version (tools inside it) needs
    no change.
  - **A `mirab-vz` you built yourself** (`vm.vz`, or on PATH) must be rebuilt
    (`scripts/build-vz-helper.sh`): mirab passes it `--disk <image>` for
    each layer, which an older helper refuses ("unknown option --disk").
    The one shipped in mirab's macOS archives is current.
  - **`mirab` library: `VmImageProgress.role` is a `string`** (a role, or a
    layer's name such as `codex`), not the `VmRole` union.
  - **A mirab older than this one never sees a layered image**: it follows
    `protocol-2/latest.json`, which stays on the last one-rootfs image
    (`v2026-12-02-…`), so it keeps working but gets no newer tools. Update
    mirab to get them.

- **The `mirab` crate: `Event` and every generated string enum are
  `#[non_exhaustive]`** (`AvailabilityResultReason`, `PrepareResultReason`,
  `TaskEndReason`, `ControlErrorCode`, `Decision`, `HeldStatus`,
  `TaskParamsRoute` and the rest in `protocol.rs`). 0.2.2 already gained
  variants in 0.2.3 (`TaskOutput`, `TaskRequest`, `TaskExited`,
  `PrepareProgress`, `PrepareLog`), which breaks a `match` with no wildcard;
  from now on a new event or reason in a later crate version doesn't break a
  build. That is at compile time only: the enums are still closed for serde,
  so this crate cannot read a value it doesn't know. A later mirab that sends
  a new event, reason or error code fails to read that frame
  (`Error::Protocol`, "unknown variant"); update the crate together with
  mirab. Affects code that matches on these without a `_` arm:
  ```diff
   match event {
       Event::Message { .. } => …,
  -    Event::Exited { .. } => …,
  +    Event::Exited { .. } => …,
  +    _ => {}
   }
  ```

- **`mirab/runner`: `runnerHostVm(configDir, log, version, signal)`'s
  `version` names a mirab-guest version** (`v2026-12-02-1796225574`), not a
  mirab release: the guest image is no longer per mirab release (mirab-guest,
  under Added). Leave it out to use the installed image, else the latest;
  name one to pin or roll back. A mirab version there (`0.2.3`) is refused
  with "is not a mirab-guest version":
  ```diff
  -runnerHostVm(configDir, log, '0.2.3-canary-abc1234')
  +runnerHostVm(configDir, log) // or a mirab-guest version
  ```

### Changed

- **Release host migrated to `addisresearch.com`** (`RELEASES`, `GUEST_RELEASES` in `src/isolation/image.ts`, `install.sh`, `crates/mirab/src/error.rs`, `scripts/changelog.ts`, `tools/pq-sign/release.json`, and release workflows): moved the release and `mirab-guest` base URL from `https://mirab-releases.addis.gg` to `https://mirab-releases.addisresearch.com`.
- **mirab-guest signing: pq-sign v0.1.0 is pinned** (`tools/pq-sign/release.json`, sha256 `b145f9a2…9657`). Nothing changes for code using mirab. It is the binary guest.yml's sign job requires installed on the signer: CI's build (pq-sign.yml run 47266575670) and Sami's build on the signer came out byte for byte the same. Until this, the sign job refused to sign.
- **Guest update checker (`scripts/check-updates.ts`)**: changed `USER_AGENT` from `mirab-updater (+https://mirab.addis.gg/inside)` to `mirab-updater (+https://github.com/addiscorp/mirab)` (APS 29).
- **`mirab control`: `availability` on a machine that has never run a VM** (no `vm` block in `isolation.json`) now answers `image_missing` ("… prepare fetches and verifies it") when this platform has a published image and the VM backend is ready, and `backend_unavailable` when the backend isn't (no hypervisor; no Firecracker, mke2fs or `/dev/kvm`). It answered `not_configured` for both, so a client never started the first task, whose start would have fetched the image. `not_configured` now means: no published image for this platform and no `vm` block. With the published image installed and no `vm` block, it answers `available: true` (that is the VM `task` boots). It still downloads nothing.
- **Guest image (`guest-agent/components.json`):** updated by hand from `scripts/check-updates.ts --lane daily` (APS 29), each digest checked against the upstream's own published checksums:
  - Linux kernel 6.12.112 → 6.12.120 (kernel.org `sha256sums.asc`);
  - Bun 1.4.3 → 1.4.5 (GitHub release digests);
  - Node.js 24.21.0 → 24.23.0 (`SHASUMS256.txt`);
  - Claude Code 2.1.310 → 2.1.331 (its `stable` release manifest).
- **`mirab control` `prepare` and VM starts download only what this machine
  lacks** (APS 29 §2). Every mirab-guest file is published and kept under the
  sha256 of its bytes, so a version that changes one tool downloads that
  tool's layer alone (a new Codex: 135 MiB, not the whole 470), and a file
  any earlier version installed is never fetched again. `prepare_progress`'s
  `file` may now be a layer's name (`bun`, `claude`, `codex`), and
  `image_total` covers only the files being downloaded.
- **Installing a mirab-guest version no longer touches a running VM, and a
  task can start while `prepare` runs.** Each file is installed once under
  its own sha256 (`vm/store/`), and the version is switched with one rename
  of `vm/guest.json`; the files the previous version used stay until the
  install after next. Before, `prepare` replaced `vm/vmlinux` and
  `vm/rootfs.ext4` in place, one after the other, so an app had to hold
  tasks back during an update. It no longer has to.
- **`prepare` reads every installed file again** and checks its sha256
  (about 8 s); one that changed on disk is said in a `prepare_log` line
  and fetched again. A VM start still trusts an installed file by its size.
- **A layer the guest can't mount fails the VM start**, with the layer's
  name, instead of a VM without that tool (`checkLayersMounted`). In the
  guest, a layer only adds: its commands are linked only where no command
  of that name exists on the base's PATH, and its settings only as
  `/etc/<layer name>` (`guest-agent/layers.sh`). The Firecracker work drive
  is found by its label, `mirab-work`.
- **`mirab runner serve` reads the installed guest image for each job**
  (`refreshVm`), not once at its start: its kernel and tool layers for the
  VM, and its base rootfs for the runner image (`ServeDeps.image` now gets
  that `VmConfig` as a third argument). Before, after two updates that
  changed the base, the next job failed with ENOENT on the base serve had
  first read.
- **A `vm` block is always one version of the image.** The kernel, rootfs
  and tool layers `isolation.json` resolves to come from one read of the
  record, so an install landing mid-start can't give a VM a rootfs with no
  layers. A `vm.rootfs` that names a file of mirab's image store which the
  installed image no longer names is refused ("…tool layers are unknown")
  unless `vm.layers` is set.
- **The base rootfs is installed sparse**: its 3 GiB image takes the 430 MB
  it holds on disk, not 3 GiB (same bytes; `ensureVmImage`).
- **A `task` fetches its program's layer when this machine doesn't have it
  yet** (`program: "codex"` after a `prepare` for Claude only), with the
  layers it requires, as part of its start; `mirab dev` asks for `bun` and
  `mirab spawn --vm <agent>` for the agent's layer the same way. The image
  never moves to a newer version on a VM start.
- **`scripts/build-vm-guest.sh <dir>`** writes the base as `rootfs.ext4` and
  each tool as `layers/<name>.sqfs`, and checks the whole guest put together
  as a VM has it. `bun run vm:image` installs the layers in
  `<config dir>/vm/layers/` and lists them in `vm/image.json`.
  `guest-agent/rootfs.Dockerfile` is the base only; Bun and the agent CLIs
  moved to `guest-agent/layers.Dockerfile`. `scripts/guest-components.ts
  --docker-args` takes `rootfs` or `layers`.

  Codex 0.173.0 and the Ubuntu base digest are unchanged.
- **Guest image: Claude Code and Codex install with their makers' own npm
  packages, pinned by lockfile** (`guest-agent/tools/<name>/`, aps#29,
  avacanada/ava#128). The image copied single binaries out of release
  archives, each pinned by a sha256 of ours; that missed Codex's
  `codex-code-mode-host`. Now each tool is a package directory
  (`package.json` with the exact version, `bun.lock` with every package it
  pulls in, per platform, by the registry's sha512), installed by
  `bun install --frozen-lockfile --production --ignore-scripts` into
  `/opt/tools/<name>`. `/usr/local/bin/claude` links to Claude Code's native
  binary; `/usr/local/bin/codex` runs Codex's JS launcher with the image's
  Bun, not Node. No install script runs (`"trustedDependencies": []` and
  `--ignore-scripts`). Neither CLI updates itself:
  `/etc/claude-code/managed-settings.json` sets `DISABLE_AUTOUPDATER=1`, and
  `/etc/codex/config.toml` sets `check_for_update_on_startup = false`. Same
  versions (Claude Code 2.1.331, Codex 0.173.0); the image is about 45 MB
  larger (Codex's package also carries `rg`, `bwrap` and its voice host).
- **`guest-agent/components.json` and a release's `<version>/components.json`:
  the `claude` and `codex` entries** have no `sha256` map any more. Instead:
  `upstream` is `{ "type": "npm", "package": …, "distTag"?: "stable" }`, and
  `install` is `{ "manager": "bun", "dir", "prefix", "bin", "entry":
  "link" | "bun", "trustedDependencies": [], "packages": [{ "name", "package", "version",
  "integrity", "os"?, "cpu"?, "libc"?, "hasInstallScript"? }] }`, the tool's
  own package first. Readers of the inventory (the /inside page) read
  versions and integrity from there.
- **`scripts/check-updates.ts`: a Claude Code or Codex update** is the new
  version from the registry (`@anthropic-ai/claude-code`'s `stable` dist-tag,
  `@openai/codex`'s `latest`). The PR bumps the tool's `package.json`,
  regenerates its `bun.lock` with `bun install --lockfile-only` (the pinned
  Bun, against the registry) and lists the new lockfile's packages in the
  inventory, in one commit, and the PR body names the packages the relock
  added or removed and any that declare install scripts. Every tool is
  relocked when the pinned Bun moves, with that Bun (the propose jobs set up
  the proposal's Bun), and a relock that pulls in anything but the tool and
  its platform packages is refused. The per-asset digest checks for these tools
  (Claude Code's release manifest, Codex's GitHub assets) are gone; both stay
  in the hourly lane.
- **Guest image (`guest-agent/components.json`)**: updated Ubuntu (`24.04 (sha256:261d8cb462e9)` -> `24.04 (sha256:541f4bc68ba6)`), Linux kernel (`6.12.120` -> `6.12.124`), Node.js (`24.23.0` -> `24.24.0`), workerd (`1.20261210.1` -> `1.20261229.1`), Codex (`0.173.0` -> `0.180.0`).

### Added

- **`mirab gateway [script]`, workerd Agent Gateway DO, and `mirab dev` front
  door** (`#135`):
  - New `mirab gateway [script]` CLI command (`--storage`, `--port`, `--host`,
    `--class`, `--allow`, `--mcp`, `--project`) boots a microVM running
    `workerd` with persistent SQLite Durable Objects mounted live at `/state`,
    `globalOutbound = "egress"` pinned to the station proxy, and a single host
    TCP reverse-proxy front door over vsock (HTTP/1.1, SSE, WebSockets).
  - Built-in `DEFAULT_GATEWAY_WORKER` (`AgentGatewayDO`) provides `GET /health`,
    WebSocket `/channel` with SQLite `messages` persistence,
    `GET /channel/history`, and optional JSON-RPC 2.0 `POST /mcp` (`--mcp`),
    forwarding turns/MCP calls to `env.AGENT_LOOP` when bound or serving
    standalone. Custom `.js`/`.ts` scripts and `wrangler.json`/`.jsonc` files
    replace the default Worker while inheriting `/state` and station egress.
  - `agentSchema` and `manifestSchema` (`src/agent/define.ts`,
    `src/agent/manifest.ts`) add an optional `worker` section (`script`,
    `storage`, `port`, `classes`, `mcp`). `mirab dev` starts the gateway front
    door by default when the VM image includes the `workerd` layer and accepts
    `--no-gateway`, `--port`, `--storage`, and `--mcp`.
  - `mirab` library (`src/index.ts`, `src/gateway.ts`) exports `startGateway`,
    `attachWorkerdGateway`, `startFrontDoor`, `renderWorkerdConfig`,
    `DEFAULT_GATEWAY_WORKER`, `discoverDurableObjectClasses`, `parseClassSpec`,
    `parseWranglerConfig`, and their TypeScript types (`WorkerConfig`,
    `WorkerdConfigOptions`, `FrontDoor`, `RunningGateway`, etc.).
- **Guest `workerd` layer, vsock `--ingress`, host `connectGuest`, and
  persistent `/state` share** (`#135`, `#136`):
  - `guest-agent/components.json` and `guest-agent/layers.Dockerfile` add an
    opt-in `workerd` (`v1.20261210.1`) layer under `/opt/tools/workerd` (no
    other layer required).
  - `mirab-guest-agent --ingress <vsock-port>:<tcp-port>` (default `9102:8787`)
    forwards incoming host vsock connections to a guest loopback TCP service
    (symmetric mirror of `--forward`).
  - `Isolation.connectGuest(port)` (`src/isolation/session.ts`,
    `vsockMembers` in `src/isolation/firecracker.ts`) dials guest vsock ports
    over the existing `vz` and Firecracker UDS; `INGRESS_GUEST_PORT` (`8787`)
    and `INGRESS_VSOCK_PORT` (`9102`) are exported from `src/isolation/vz.ts`.
  - `vz/mirab-vz.swift` accepts repeatable `--share TAG=DIR` flags,
    `guest-agent/init-mirab.sh` mounts optional virtio-fs tag `state` at
    `/state`, and `VmStartOptions.stateDir` passes an uncloned read-write host
    directory to `startVz` for persistent SQLite Durable Object storage.
- **`mirab control`: `prepare` and `image_info` take `programs`** (tool
  names, e.g. `["codex"]`): only those tools' layers, each with the layers
  it requires (`codex` brings `bun`), and the base. For "this provider was
  just turned on". Layers already installed stay and move to the new
  version with the rest; without `programs`, every layer. `image_info`
  answers `files`: the base files and every layer of the version, each with
  `kind`, `version`, `requires`, `wanted`, `installed`, `size`, `disk_bytes`
  and `download_bytes`, and its `download_bytes` total now counts only what
  this machine lacks. The `mirab` crate: `Client::prepare_programs(&[..])`,
  `Client::image_info_programs(version, &[..])`, and
  `ImageInfoResult::files`. The control protocol stays version 1 (new
  optional fields).
- **`mirab` library: `ensureVmImage`, `prepareVm`, `guestImageInfo` and
  `releaseImageInstalled` take `programs`**; `requireVm` / `runnerHostVm`
  take it as a fifth argument; `vmImagePaths(configDir).layers` and
  `VmConfig.layers` (`isolation.json` `vm.layers`: `[{ "name", "path" }]`)
  name the tool layers a VM attaches; `guestImageInfo` returns `files`.
- **mirab-guest's manifest lists the base and each layer** for every
  platform (`platforms.<platform>.layers`: `name`, `version`, `requires`,
  `file`, `sha256`, `size`, `unpacked`), every file at
  `mirab-guest/blobs/<sha256>/<name>`, and each entry's `inputs`: the sha256
  of what the file was built from. guest.yml builds and uploads a file only
  when its inputs changed (the base: also when its Ubuntu packages did), and
  otherwise keeps the published latest's entry, byte for byte
  (`scripts/vm-release.ts build --previous`, `helper`, `files`).
- **`guest-agent/components.json`: `layer`** on `bun`, `claude` and `codex`
  (`{ "requires": [...] }`): the component is a layer of the image, mounted
  at `/opt/tools/<id>`. `schemaVersion` stays 1 (a new optional field).
  `bun scripts/guest-components.ts --layers` lists them.
- **`mirab-vz run --disk <image>`** (repeatable): one more disk after the
  root, read-only.
- **A release's `<version>/components.json` lists every Ubuntu package in the
  guest image, with its version** (`ubuntu.installed.x64` and `.arm64`:
  `[{ "package", "version" }]`, from `dpkg-query` at image build;
  `bun scripts/guest-components.ts --publish`).
- **`guest-agent/tools-check.sh`: each agent CLI makes a real tool call,
  offline**, in every rootfs build (`scripts/build-vm-guest.sh`) and inside a
  task VM (vm-linux CI): with Ava's flags, against a stand-in model API on
  127.0.0.1, a fresh nonce comes back through Claude Code's Bash tool and
  Codex's exec tool in its code-mode host. Also each CLI's version and its
  own doctor. No account, no secret.
- **`bun scripts/guest-components.ts --check-installed`**: every rootfs build
  fails unless the image installed exactly each lockfile's packages for its
  platform (a platform package that 404'd, or a musl build next to the glibc
  one, both used to install without an error).
- **The guest image is mirab-guest, a signed rolling release**
  (`src/isolation/guest-image.ts`, `src/isolation/image.ts`,
  `.github/workflows/guest.yml`; addiscorp/aps#29 as amended by Sami on
  2 Dec). Every image build (a merge to main that changes the guest, the
  daily run after the 02:00 MST update check, or by hand) publishes
  `mirab-guest/<version>/` on mirab-releases.addis.gg and moves
  `mirab-guest/latest.json`; versions are `v<YYYY-MM-DD in MST>-<unix epoch
  seconds>` (`v2026-12-02-1796225574`), immutable, and stay published. There
  is no canary or stable for the image; mirab keeps semver, canary then
  stable. Each `manifest.json` names its guest protocol and `min_mirab`, and
  is signed with Ed25519 (`manifest.json.sig`, base64 of the raw signature,
  key `MIRAB_GUEST_SIGNING_KEY`); mirab verifies the signature with the key
  in its source (`GUEST_PUBLIC_KEY`) before reading the manifest, then every
  file's sha256 as before. A missing, malformed or wrong-key signature, a
  manifest changed after signing, or one naming another version is refused
  with a `VmImageError` and nothing installed. VM starts use the installed
  image offline; `prepare` installs a newer `latest` this mirab can run, and
  keeps the installed image (saying why in `prepare_log`) when `latest` is
  out of reach, older than the installed one (a downgrade is taken only when
  that version is named), or needs a newer mirab or another protocol. A
  mirab follows its own guest protocol's pointer
  (`mirab-guest/protocol-<N>/latest.json`), so a protocol bump never leaves
  a released mirab without an image; `min_mirab` is fixed per protocol
  (`MIN_MIRAB_BY_PROTOCOL`). No pointer is taken below this mirab's floor
  (`GUEST_FLOOR`, and the release's stamped `guest_floor`: the verified
  latest when packaged) or below the version `vm/image.json` records; a
  `latest` older than 14 days is logged as possibly frozen; a file that
  unpacks past its manifest size is stopped at the first extra byte; the
  manifest carries `published_at` and `components.json`'s sha256.
  `lib/release.json` stamps `guest_key`, the key's fingerprint; a stamp that
  is damaged or names another key refuses every image, installed or not
  (`readStamp`, `VM_STAMP_DAMAGED`). `vm/image.json` records the version and
  the key; an image installed under another key, or by a mirab release
  before mirab-guest, is fetched again. `release.yml` no longer builds,
  writes or pins any image (its `images` and `vm-manifest` jobs moved to
  `guest.yml`); `scripts/vm-release.ts` is now `build | version | manifest |
  sign | verify | check-latest | install | floor`. guest.yml publishes only
  from main, boots the new version by name (the live VM tests) before any
  pointer moves (`vm-release.ts install` turns `vm` on in the config dir's
  isolation.json, as `bun run vm:image` does), and moves a pointer only
  forward in time and history (`check-latest` refuses to move an existing
  pointer without its manifest and this commit).
  Every job that holds a key in guest.yml, release.yml and promote.yml runs
  the pinned Bun checked by sha256 (`scripts/pinned-bun.sh`), with each key
  given only to the steps that use it. A canary from before keeps its `vm/`,
  and `promote.yml` still promotes it with that canary's own scripts.
- **`mirab control`: `image_info`, `prepare`'s `version`, and reason
  `image_incompatible`** (`src/control/protocol.ts`; the `mirab` crate:
  `Client::image_info`, `Client::prepare_version`, `ImageInfoResult`,
  `PrepareResultReason::ImageIncompatible`). `image_info` says which
  mirab-guest `prepare` would install, whether this mirab can run it, and
  its download and disk sizes, from the signed manifest alone. `prepare`
  with `version` installs that version (a pin or a rollback); two
  `prepare`s for different versions no longer join each other. With an
  image installed, `image_info` answers offline from its record (nothing to
  download); for an image this mirab can't run it names that version.
  `image_incompatible` replaces `image_unavailable` when the image needs a
  newer mirab. The protocol number stays 1.
- **`mirab-vz` ships in the macOS archives** (`mirab-darwin-x64.tar.gz`,
  `mirab-darwin-arm64.tar.gz`: `mirab-darwin-<arch>/libexec/mirab-vz`),
  the helper release.yml's `vz` job built for that Mac, checked by its
  staged sha256 and by the smoke job (entitlement, and mirab uses it). An app embedding
  mirab signs it with its own identity (with `vz/mirab-vz.entitlements`).
  A packaged mirab uses it (`vm.vz`'s default; `bundledVz`, `defaultVz`
  exports of `src/isolation/image.ts`) and no longer downloads the
  image's, which mirab-guest keeps for a mirab that ships none. `mirab
  image pull macos` runs the bundled helper without checking it against
  `vm/image.json`. `scripts/package.sh` takes a dir holding
  `<platform>/mirab-vz.gz` as a fourth argument.

- **`mirab control`: `task` and `task_stop`**, a contained task: one command
  run to its end in a VM of its own, for a program that hands work to a
  terminal agent (`docs/control.md`, `src/task.ts`). The VM has a copy of one
  folder (`workspace`) and no other file of the host's, no network device,
  and the station as its only way out, which lets it reach the hosts the task
  names (`domains`, no wildcards) and one model route (`route`: `claude`,
  the token from harar, never in the VM). It ends by itself, by `task_stop`,
  or at its time or output limit; ended from outside, the VM is killed and
  nothing comes back. Ending by itself, what it changed comes back to
  `workspace`, up to `max_sync_bytes`. New events: `task_output` (each line
  it printed), `task_request` (each request the station passed on or refused,
  from the station's audit lines, outside the VM) and `task_exited`. The
  protocol number stays 1: nothing an existing client reads has changed. A
  mirab older than 0.2.3 answers `task` with `bad_request`.
- **`task`: `secret_files` and `secret_env`**, for a program that must hold its own sign-in (a subscription CLI signed in as the person who runs it). The files are written into the VM at launch (absolute guest paths outside `/workspace`, so they never sync back; mode 0600 or less; at most 8 secrets of 64 KiB each), and the variables are given to the program. Both go with the VM. Neither appears in any event, log or audit line, and their bytes are replaced with `[secret]` in every line the program prints and in a failure's note. The station's proxy variables are still set last, so a secret can't move the program off the station.
- **`task`'s time limit is held on the host too:** 5 s after `timeout_ms` the host ends the VM itself, whatever the guest says (a process that leaves its group, or a stopped guest agent, can't keep a VM alive past its limit). A secret file's path must already be normalised (`//workspace/x`, `/./workspace/x` and a trailing `/` are refused).
- **The `mirab` crate: `Client::task`, `TaskSpec`, `Task`, `TaskStopper`**, `SecretFile` and `SecretValue` (whose `Debug` never shows the value), and the `TaskRequest`, `TaskEndReason` and `TaskParamsRoute` types.
- **`mirab control`: `prepare`** fetches, signature-checks and sha256-verifies the published VM image into `<config dir>/vm` if it isn't installed, so a client can do the first download (about 400 MB with Claude Code and Codex in the image) before its first `task` rather than inside the task's start. Call it again whenever you want the newest guest image (mirab-guest, below): it installs a newer `latest` this mirab can run. It answers as `availability` does, or with reason `image_unavailable` (offline, not published, a file that isn't the manifest's or is longer than it says, no bytes for 60 s; `detail` says which, and nothing is installed). While it downloads it sends `prepare_progress` (`file`, `done`, `total`, `image_done`, `image_total`, compressed bytes; `done` never passes `total`) and `prepare_log` events, which belong to no session. Installed already, it answers at once with no network; on a platform with no published image it answers as `availability` does. Every caller shares one download: `prepare`, a `task`'s or `start`'s VM, and `mirab spawn --vm`, in one process and, through a lock file in `<config dir>/vm`, across processes. A client that leaves (stdin closed, SIGTERM) stops a download only it wanted (one a `prepare`, `task`, `start` or `manifest` of that connection began), and its partial files are removed; partial files a killed process left are removed by the next download. A slow download that keeps sending is never cut off or taken over; one that sends nothing for 60 s fails. Every file is fsynced before the record that vouches for it. The protocol number stays 1. The `mirab` crate: `Client::prepare`, `Client::prepare_events`, `PrepareResult`, `PrepareResultReason`; `Event` gains `PrepareProgress` and `PrepareLog`.
- **Guest image component inventory and update checker (`guest-agent/components.json`, `scripts/guest-components.ts`, `scripts/check-updates.ts`)**: single machine-readable inventory of the microVM guest image (Ubuntu 24.04 pinned by OCI image digest, Linux kernel, `mirab-guest-agent`, Bun across guest and host packages, Node.js, and Claude Code on its `stable` channel). `guest-agent/rootfs.Dockerfile`, `scripts/build-vm-guest.sh`, `scripts/build-vm-image.ts`, `scripts/package.sh` (replacing `scripts/bun.json`), and the release/promote workflows all read from it; each mirab-guest version publishes `mirab-guest/<version>/components.json` immutably to `mirab-releases.addis.gg`. Split read/write detect-and-propose workflows (`check-updates-hourly.yml`, `check-updates-daily.yml`) check upstream releases with strict release-version validation, conditional requests, and per-fetch timeouts.
- **Codex in the guest image** (`guest-agent/rootfs.Dockerfile`, #107): `codex`
  0.173.0 at `/usr/local/bin/codex` next to Claude Code, for a `task` that
  runs it on the person's own ChatGPT sign-in (`secret_files`). The static
  musl build, pinned by version and sha256 in `guest-agent/components.json`
  (GitHub's per-asset digest) and checked hourly for updates. The compressed
  image grows by about 120 MB, so a first download is about 400 MB.

### Fixed

- **guest.yml could not move `latest.json` to the first layered (protocol-3)
  mirab-guest**: `scripts/vm-release.ts check-latest` read the manifest
  `latest.json` named, a protocol-2 one with flat file paths, by the
  protocol-3 schema and refused it ("… is not under its sha256"). It now
  verifies that manifest's signature and reads it by its own protocol's
  schema (`publishedManifest`, `legacyGuestManifestSchema` in
  `src/isolation/guest-image.ts`); the forward-only and ancestry rules are
  unchanged and hold across the protocols. `protocol-2/latest.json` is
  never written.

- **Release staging survives a failed download** (`scripts/r2.ts`). Two release runs on 2 Dec failed with only `r2.ts: an unexpected error has occurred`, Bun's S3 client's whole message, after one staged file had come down fine.
  - Every staging upload, check and download is now retried three times with backoff (2 s, 8 s, 30 s).
  - Each attempt's bytes are checked. An object whose size in the bucket isn't what stage recorded, or bytes that come down whole with the wrong sha256, fail at once, since a retry can't fix a bad stage.
  - Errors are logged in full, with name, code, status and cause, and the file they belong to.
  - Each attempt has a time limit (2 minutes plus time for its bytes at 512 KB/s), since both failed runs stalled, for 43 and 5.5 minutes. Downloads go to `<file>.part` and are renamed only once they match, so a failed attempt leaves no wrong bytes under the real name. Reading `files.json` and `clean` are retried too.
- **Codex can use its tools in a `task`** (`guest-agent/rootfs.Dockerfile`,
  `guest-agent/components.json`, avacanada/ava#128). Codex 0.173.0 runs every
  tool call through a second program, `codex-code-mode-host`, which the image
  didn't have: every tool failed ("failed to spawn code-mode host
  /usr/local/bin/codex-code-mode-host: host executable was not found") and
  the task changed nothing. Codex now comes from its own npm package (see
  Changed), whose platform package carries the host next to `codex`, where
  Codex looks for it. Every image build checks that Codex starts it.
- **A host a `task` was refused is no longer an escalation** (`mirab
  control`'s `task`). The station refused it, as it should, and also recorded
  an ask for a person under `<config dir>/asks/`: it showed in `mirab
  escalations`, under an agent name (`task:<id>`) no grant could ever reach,
  and stayed after the task. Codex asks for `ab.chatgpt.com` in every task,
  so each one left one. A task's escalation state is now its own and goes
  with it: the refusal is still a `task_request` event (`allowed: false`)
  and a line in the station's audit, and nothing waits for a person. The
  caller owns the allow-list (`domains`). `mirab spawn --vm` and `mirab dev`
  are unchanged: their refusals are still asks a person answers.

- **An unreadable `<config dir>/vm/image.json` no longer counts as a
  hand-built image.** A record cut short or emptied (a power cut or a kill
  during an install) made `availability` say `available: true` with half an
  image, and nothing repaired it. Such a record now reads as no image:
  `availability` says `image_missing`, and `prepare` (or the next VM start)
  installs it again. The record is written whole and renamed into place,
  after every file (the old record is removed first), and `bun run vm:image`
  writes its record the same way.
- **A hand-built image (`bun run vm:image`) on a platform with no published
  image (linux-arm64) boots:** a `task`'s VM start no longer stops at "no VM
  image is published" before seeing it.

### Fixed

- **The update checks run on their schedules, and a proposed Bun never runs
  where a token is** (`.github/workflows/check-updates-hourly.yml`,
  `.github/workflows/check-updates-daily.yml`, `scripts/check-updates.ts`,
  `scripts/guest-components.ts`; APS 29 §6, Sami 2 Dec). Hourly at minute 0
  for the hourly lane, daily at 09:00 UTC (02:00 MST) for everything; the
  `mirab-updater` App opens the PRs. Three jobs, no GitHub artifact or
  Actions cache between them (job outputs, each re-checked by sha256), and
  every `setup-bun` with `no-cache` (in `release.yml` and `promote.yml` too):
  `check` plans the exact inventory the lane PR will carry (`laneTarget`,
  after the other-lane, rejected and main filters: a rejected Bun is never
  fetched); `relock` relocks the tools that plan moves with the Bun it pins,
  fetched from GitHub against the pinned sha256 and run only inside a
  container that gets nothing from the runner but the package.json it
  relocks, on a throwaway GitHub-hosted VM, with capped memory and
  processes, a 5-minute limit, and removal on cancel (`--prepare-locks`,
  `containerRelock`; one relock per package.json per run); its bun.lock
  comes out as a tar stream and is taken only as a regular file under 2 MB,
  never through a link; `propose`, holding the App token, runs main's Bun, commits
  exactly that plan with those lockfiles (`--plan`, `--locks`) or stops, and
  checks each lockfile is for its package.json (the tool at exactly the
  pinned version, one workspace, no overrides, patches or trusted scripts)
  and resolves only from the registry (`checkToolLock`, which the inventory
  check uses too; a lockfile that doesn't parse is never quoted). A blocked
  lane exits 0 once its comment is on the PR. The ETag cache is gone with
  the Actions cache: each check is a plain GET per source.
- **Guest update checker lanes (`scripts/check-updates.ts`, `.github/workflows/check-updates-hourly.yml`, `.github/workflows/check-updates-daily.yml`)**: enforced one owner per component across hourly and daily lanes (any component touched by the other lane's open PR is covered at any version, omitted from saved ETag caches, and serialized via a shared `propose` concurrency group); automatically refreshed behind-`main` lane PRs when `main` changes `CHANGELOG.md` or `guest-agent/components.json` even with no new upstream updates; skipped `propose` when no actionable updates or refreshes are needed; prevented downgrades and equal-version proposals against `main`; suppressed reopening closed-unmerged (rejected) component versions until a newer release ships; reported and skipped broken other-lane branch schemas without halting the active lane; restricted updater commit matching to the configured App bot login (`mirab-updater[bot]` by default, configurable via `updater_bot_login` input / `MIRAB_UPDATER_BOT_LOGIN` var) and posted/updated a single blocked comment on the PR; preserved `CHANGELOG.md`'s trailing newline; fixed `propose` job `if:` conditions with `!cancelled()`; and added strict Zod validation of `proposal-*.json` in `--apply-proposal`.

### Upgrade notes

- **An app that embeds mirab for macOS** signs
  `mirab-darwin-<arch>/libexec/mirab-vz` with its own identity and the
  `com.apple.security.virtualization` entitlement, as it signs
  `libexec/bun`, and pins the archive by its sha256 as before: that pin now
  covers the mirab-guest key too, so every guest image it runs is one
  guest.yml signed.
- **After updating mirab**, call `prepare` once: an image an earlier 0.2.3
  canary installed (`vm/image.json` naming a mirab version) is replaced by
  the latest mirab-guest.
- **After updating to a mirab with the layered image** (guest protocol 3),
  call `prepare` once: it installs the layered mirab-guest (about 470 MiB,
  once; later versions download only the layers that changed). Until then a
  one-rootfs image already installed keeps working, offline too. An app that
  held its tasks back while `prepare` ran can stop doing so, and one that
  shows providers can call `prepare` with `programs` when one is turned on.

## 0.2.2

### Added

- **`mirab control`**: a versioned machine interface, JSON lines on stdin and
  stdout, for programs that run agents: availability, manifests, sessions,
  messages, typed events, held requests and their answers, guest files, and
  sub-agents in VMs (`docs/control.md`). Its one definition is
  `src/control/protocol.ts`; `protocol/control.v1.json` and the Rust types
  are generated from it, and CI fails if they differ.
- **The `mirab` Rust crate** (`crates/mirab`): a typed async client for the
  installed mirab. It never bundles or downloads the binary.

### Fixed

- **A compiled mirab can start agents.** `bun build --compile` binaries
  stopped at the first use of the station's certificates (`reflect-metadata`
  wasn't loaded first), and couldn't build the guest's agent loop from source
  that isn't on disk. The loop is now embedded at build time.
- **Linux guests have `/dev/fd`, `/dev/stdin`, `/dev/stdout`, `/dev/stderr`
  and a tmpfs `/dev/shm`** (`guest-agent/init-mirab.sh`, every Firecracker
  and vz guest: `mirab spawn --vm`, agent sessions and runner VMs). The guest
  mounted a bare devtmpfs, so bash process substitution (`<(...)`) failed
  with `/dev/fd/63: No such file or directory`, and POSIX shared memory and
  Chromium had no `/dev/shm`. Runner images are rebuilt from the new base
  image on their own (their cache key includes it); jobs that worked around
  the missing links can drop the workaround.

## 0.2.1

### Breaking

- **Setup hints in errors and constants name the installed binary, not the
  checkout's script.** Affects code that matches on mirab's error text or on
  these library constants; code that only prints them needs nothing.
  - `NETWORK_SETUP` (`src/isolation/container.ts`) and `SETUP_COMMAND`
    (`src/isolation/network.ts`) are now typed `string`, not a string literal,
    and their value depends on `$USER`:
    ```diff
    - "sudo scripts/vm-network-setup.sh"
    + "sudo mirab vm network setup --user <$USER, or <name> when unset>"
    ```
  - Fix hints in errors start with `To fix:` (host user tier, Colima mounts,
    the `mirab-egress` container network, a missing Colima) or
    `set it up with:` (VM network, vz network filter) instead of
    `Needs Sami:`:
    ```diff
    - egress is set to allow but the VM network is not set up (…). Needs Sami: sudo scripts/vm-network-setup.sh
    + egress is set to allow but the VM network is not set up (…). set it up with: sudo mirab vm network setup --user <name>
    ```
    Match on the reason before the hint, not on the hint.
- **License: MIT** (was Apache-2.0; APS 17). `LICENSE` and `package.json`'s
  `license` changed. Nothing to change in code; update any license inventory
  that lists mirab.

### Changed

- **Seccomp filters set inside a guest now take effect** (PR #91, #89). The
  x86_64 guest kernel (`guest-agent/kernel-x86_64.config`, Firecracker's
  `vmlinux` and the Intel-Mac vz `bzImage`) has `CONFIG_SECCOMP` and
  `CONFIG_SECCOMP_FILTER`: Docker's default profile, systemd's
  `SystemCallFilter=` and Chromium's sandbox now apply in a guest, as on a
  stock Ubuntu kernel. A guest program that set a filter and relied on it
  being ignored now gets the filter. Before, `/proc/self/status` had no
  `Seccomp:` line; now it reads `Seccomp: 0` until a filter is set. The arm64
  vz kernel (`Image`) is unchanged.
- The `vm network` commands describe both platforms: `mirab vm network setup
  | remove | status` work on Linux as well as macOS (see Added).
- Release builds run on our own runners (`ci-release` group:
  `host-linux-x64`, `host-macos-x64`, `host-macos-arm64`); pull request CI
  stays on GitHub-hosted runners. No change to what is published.

### Added

- **`sudo mirab vm network setup --user <name> [--slots N] [--dry-run]` on
  Linux**, from the installed binary (was `sudo scripts/vm-network-setup.sh`
  from a checkout). It writes `/etc/mirab/vm-network.nft` (table
  `inet mirab_vm`), `/usr/local/libexec/mirab-vm-network`,
  `/etc/systemd/system/mirab-vm-network.service` and
  `/etc/sysctl.d/90-mirab-vm.conf`, then brings up bridge `mirabbr0`
  (172.31.250.1/24) and `--slots` (default 16) isolated tap devices owned by
  `<name>`. Guests reach the internet, never the host, the LAN, the tailnet
  (100.64/10), link-local or each other. `sudo mirab vm network remove`
  undoes it; `mirab vm network status` reports it. It refuses on NixOS
  (`/etc` comes from the configuration: enable it declaratively).
- `mirab/runner` exports, for a forge adapter's Linux service install:
  `setupLinuxNetwork`, `removeLinuxNetwork` (the command above as functions;
  options `{ user?, slots?, dryRun?, log? }`), `FIRECRACKER_PIN` (the
  contents of `scripts/firecracker.json`) and `installFirecracker(dir, { fetcher?, log? })`,
  which puts the pinned Firecracker at `<dir>/firecracker` and keeps a
  matching one. The npm package now ships `scripts/firecracker.json`.
- **An `aws` runner toolset**: `defineRunner({ image: { tools: { aws: '2' } } })`
  (`'2'`, `'2.31'` or `'2.31.20'`; Linux images) installs AWS CLI v2 at
  `/usr/local/bin/aws`, its download checked against AWS's signing key
  (fingerprint `FB5DB77FD5C118B80511ADA8A6310ACC4672475C`, pinned in
  `src/runner/aws-key.ts`) and
  adds `gnupg` and `unzip` to the image's packages. `ResolvedTool['tool']`
  gains `'aws'`; `runnerRecipe(def, { fetchBytes })` and
  `resolveTools(tools, platform, fetch, fetchBytes)` take a byte fetcher for
  the signature.
- **Landlock in the x86_64 guest kernel** (PR #91): `CONFIG_SECURITY`,
  `CONFIG_SECURITYFS`, `CONFIG_SECURITY_LANDLOCK`, `CONFIG_LSM="landlock"`.
  `landlock_restrict_self` works in a guest (gelada), and
  `/sys/kernel/security/lsm` lists `capability,landlock` once securityfs is
  mounted. Landlock does nothing until a program asks for it.
- **`CONFIG_VMGENID` in the x86_64 guest kernel** (PR #91): the guest reseeds
  its random number generator after a Firecracker snapshot restore (the
  driver binds Firecracker's `VMGENCTR` device).
- `scripts/firecracker.json` lists the jailer's sha256
  (`jailer-v1.17.0-x86_64`), for consumers that run the jailer (PR #91).

### Fixed

- **Stable releases carry the guest images** (PR #91). Promoting a canary now
  copies its `vm/` to `<X.Y.Z>/vm/` (same bytes, each checked against the
  canary's manifest) with `vm/manifest.json` naming `X.Y.Z`, and reads every
  file back before `latest.json` moves. Before, stable 0.2.0 had no
  `0.2.0/vm/manifest.json`, so the npm library at a stable version could not
  fetch its VM image. To follow the latest stable: read `version` from
  `https://mirab-releases.addis.gg/latest.json`, then fetch
  `<version>/vm/manifest.json`. New: `bun scripts/vm-release.ts promote`.
- The `aws` toolset checks its install by full path (`/usr/local/bin/aws
  --version`): runner build steps run with a minimal `PATH`.

### Upgrade notes

1. Install 0.2.1: `curl -fsSL https://mirab-releases.addis.gg/install.sh | sh`,
   or `npm install mirab@0.2.1` for the library.
2. Linux hosts that ran `sudo scripts/vm-network-setup.sh`: run
   `sudo mirab vm network setup --user <the user whose VMs use it>` once,
   then `mirab vm network status`. Without it, Firecracker guests have no
   network device (`mirab spawn --vm` says so).
3. The guest image is fetched again on first VM use (it is per release): no
   step needed. A hand-built image (`bun run vm:image`) is never replaced;
   rebuild it from a 0.2.1 checkout to get the new kernel.
4. Code matching mirab's setup hints: see Breaking.

## 0.2.0

The first release on `mirab-releases.addis.gg` and npm (`mirab`), brought
over from gild with its history.

- Agents in VMs on your own machine: `mirab init`, `mirab spawn --vm`,
  `mirab dev` (the agent in its own VM, live sync and sync-back), Claude Code
  in a VM on the person's own subscription.
- VM backends: Firecracker on Linux x64, Virtualization.framework (`vz`) on
  Apple silicon and Intel Macs, one mirab kernel (Linux 6.12) and one rootfs
  recipe; published guest images per release, fetched and verified on first
  use. macOS guests on Apple silicon (`mirab image pull macos`).
- The way out of a VM is the station: a domain whitelist, model routes and
  keys from harar swapped in on each key's own host (the VM holds
  placeholders), escalation asked of a person outside the VM, rixse's gateway.
- Agent images (`packages`, built once, cached, updated by booting) and
  `mirab image list | prune`.
- CI runners (`mirab/runner`): `defineRunner`, one job per fresh VM,
  forge-neutral, `mirab-<os>-<arch>` labels, a host budget and on-demand
  pools; rust, node and go toolsets.
- `mirab vm network setup` for vz on macOS (a pf anchor).
- Releases: nightly canaries, promoted to stable with the same bytes; the npm
  library follows each release.
