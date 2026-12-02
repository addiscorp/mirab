# microVM guest image

`mirab spawn --vm`, agent sessions and CI runners (docs/RUNNERS.md) boot a microVM from a
kernel and a read-only ext4 root filesystem holding `mirab-guest-agent` and
`/init-mirab.sh`. All of it comes out of this repository.

Which VM `--vm` uses:

| host | backend |
|---|---|
| Linux x64 | Firecracker (on `PATH`, below) |
| macOS, Windows | Multipass: not yet in mirab (its VM installs mirab from npm, where mirab isn't published); `--vm` refuses with that reason |
| macOS with a `vm` block in `<config dir>/isolation.json` | Virtualization.framework (`vz`), the guest image below |

## Firecracker (Linux x64)

gild shipped Firecracker inside its npm platform package. mirab has no npm
package yet, so install Firecracker v1.17.0 yourself (`scripts/firecracker.json`
pins the version and sha256 gild used).

mirab runs, in this order: `vm.firecracker` from `isolation.json`, the
`firecracker` next to the mirab executable, then `firecracker` on `PATH`. The
host still needs `/dev/kvm` (read and write for your user) and `mke2fs`
(e2fsprogs).

## Network, git and getting work out

A Firecracker guest has **no network device** until the owner runs, once,
from the installed binary:

```sh
sudo mirab vm network setup --user <name>   # the user whose VMs use it
mirab vm network status
```

It creates a `mirabbr0` bridge and `--slots` (default 16) tap devices owned by
that user and isolated from each other, with nftables rules that allow the
internet and deny the host, the LAN, the tailnet and metadata addresses. The
rules load before any device exists. A systemd unit (`mirab-vm-network`)
recreates it all at boot; `sudo mirab vm network remove` undoes it, and
`--dry-run` prints every file and command first. It needs iproute2, nftables
and systemd. On NixOS, `/etc` comes from the configuration, so enable it
declaratively instead. Until then `mirab spawn --vm` says so:

```
mirab: vm network: none, egress blocked (no mirabbr0 bridge; enable with: sudo mirab vm network setup --user <you>)
```

A `vz` guest on a Mac is the same: no network device until the owner runs,
once, from the installed binary:

```sh
sudo ~/.mirab/bin/mirab vm network setup --dry-run   # what it writes and runs
sudo ~/.mirab/bin/mirab vm network setup
mirab vm network status
```

It writes a pf anchor (the internet passes; the Mac, its LAN, the tailnet,
link-local and multicast don't), checks it with `pfctl -n`, loads it from a
LaunchDaemon that runs only `/sbin/pfctl`, and writes the root-owned marker
`/etc/mirab/vz-network.json` that mirab reads. `sudo ~/.mirab/bin/mirab vm
network remove` undoes all of it.

So on Linux the agent **edits in the VM and the host commits and pushes**:

- The working directory, `.git` included, is copied into the guest at
  `/workspace`. Git works there (mirab sets `safe.directory=/workspace` for the
  guest, whose files keep your uid while the agent runs as root), so the agent
  can diff, branch and commit locally.
- File changes come back to the host at exit and with `mirab sync <id>`,
  three-way against what was copied in; a file you changed on the host
  meanwhile is kept and the guest's copy saved aside.
- Changes under `.git` never come back (host Git metadata is protected): a
  commit made in the guest stays in the guest, and the session keeps its VM
  workspace for recovery (`~/.mirab/sessions/<id>.vm-*`, `recovery.json`) and
  exits nonzero. Have the agent leave its changes uncommitted, then commit,
  push and open the pull request on the host (`mirab pr create … --agent <label>`).
- No token, mirab key or `mirab` binary enters a Firecracker guest; the clone's
  credential helper points at the host's mirab and is not usable inside.

Multipass (macOS and Windows) is not available in mirab yet: gild copied the
agent's key and token into that VM, which mirab won't do, and its VM installs
mirab from npm, where mirab isn't published. `--vm` refuses with that reason.

## Published images (nothing to build): mirab-guest

The guest image is **mirab-guest**, a rolling release of its own (APS 29 as
amended by Sami on 2 Dec, addiscorp/aps#29). There is no canary or stable for
it: every build is a new version, and one `latest` pointer names the newest.
mirab itself keeps semver, canary then stable (APS 9). `.github/workflows/guest.yml`
builds and publishes it on our release runners: on a merge to main that
changes what the image is built from (`guest-agent/`, `vz/`, the build
scripts, the guest protocol), after the daily update check (09:00 UTC,
02:00 MST, so Ubuntu's package updates land even when no pin moved), and by
hand (`workflow_dispatch`).

| platform | files | built on |
|---|---|---|
| `linux-x64` (Firecracker) | `vmlinux`, `rootfs.ext4` | `host-linux-x64`: `bun scripts/vm-release.ts build x64` (one kernel compile gives this `vmlinux` and darwin-x64's `bzImage`) |
| `darwin-x64` (vz) | `bzImage`, `rootfs.ext4`, `mirab-vz` | the same x64 build; `host-macos-x64`: `scripts/build-vz-helper.sh` (ad hoc signed) |
| `darwin-arm64` (vz) | `Image`, `rootfs.ext4`, `mirab-vz`, `mirab-guest-agent` | `host-macos-arm64`: `bun scripts/vm-release.ts build arm64` (Colima), `scripts/build-vz-helper.sh`, the macOS guest agent |

It lives in the same bucket as mirab's releases, under its own prefix
(`mirab-releases`, APS 12; mirab's own directories are version numbers, so
nothing collides):

```
https://mirab-releases.addis.gg/mirab-guest/
  protocol-<N>/latest.json           {"name":"mirab-guest","version":"v2026-12-02-1796225574"}:
                                     the newest image for guest protocol N (what a mirab follows)
  latest.json                        the newest image of all (for people and the site)
  <version>/manifest.json            name, version, protocol, min_mirab, commit, published_at,
                                     sha256 and size of every file and of components.json
  <version>/manifest.json.sig        the manifest's Ed25519 signature
  <version>/<platform>/<name>.gz     one gzip per file
  <version>/components.json          guest-agent/components.json plus each image's Ubuntu packages
```

A version is `v<YYYY-MM-DD>-<unix epoch seconds>`: the date is the MST
calendar date (fixed at UTC−7 all year, the daily run's zone) of that epoch,
zero-padded, so versions sort by time as text. It is taken when the publish
job starts. Versions are immutable (cached for a year) and stay published.
The pointers are `no-cache`, and move only after guest.yml's `boot` job
installed the new version by name from the public bucket (as any mirab
does) and ran the live VM tests on it; and only forward: newer in time, and
built from a descendant of the commit the pointer named (`vm-release.ts
check-latest --manifest --commit`). Only main publishes.

A pointer per guest protocol means a protocol bump leaves the old protocol's
pointer on its last image: a mirab released before the bump still installs
the newest image it can run, fresh machine or not. `min_mirab` is fixed per
protocol (`MIN_MIRAB_BY_PROTOCOL`); an image that needs a newer mirab is a
new protocol, so a pointer never leads to an image its mirab can't run.

### The manifest is signed

`manifest.json.sig` is one line: the base64 of the raw 64-byte Ed25519
signature of `manifest.json`'s exact bytes (what `openssl pkeyutl -sign
-rawin` and node's `sign(null, …)` produce). guest.yml signs with the secret
`MIRAB_GUEST_SIGNING_KEY` (environment `release`; a PKCS#8 PEM, as `openssl
genpkey -algorithm ed25519` writes it), given to that one step only, and
then checks the signature with the public key in mirab's source before
anything is uploaded, and again on the bytes read back from the bucket.

The public key is a constant in mirab's source,
`GUEST_PUBLIC_KEY` in `src/isolation/guest-image.ts`, and a packaged mirab
stamps its fingerprint (sha256 of the key's DER) in `lib/release.json`:

```json
"guest_key": "2526c0db9d7a53a89585f492ed0d7b8547c0d81a11a5e5512eaa207bd75518ab"
```

The stamp is a self-check of the archive (the key is in the same
archive's source); what pins the key is pinning the archive (an app that
ships mirab, by its sha256). Rotating the key is a mirab release
with the new key; an image installed under the old key is fetched again.
A `lib/release.json` that is empty, cut short, unreadable, malformed, or that
names another key than the source holds is damaged: every VM image is
refused, installed or not, with "this mirab's release stamp is damaged (…);
reinstall mirab" (`readStamp`, `VM_STAMP_DAMAGED`). The release smoke job
imports the shipped `image.ts` with the archive's own Bun and checks the
stamp and its `mirab-vz` (`scripts/check-packaged.ts`).

### What mirab does with it

On first VM use (`--vm`, `--isolation vm`, a job or host default asking for
`vm`) mirab, showing progress:

1. reads `protocol-<its guest protocol>/latest.json` (or uses the version it
   was told to: `prepare`'s `version`, `prepareVm` / `ensureVmImage`
   `version`, for a fixed setup or a rollback). A pointer is refused when it
   names a version older than this mirab's floor (`GUEST_FLOOR`, raised by
   hand to retire an image, or the release's stamped `guest_floor`, the
   verified latest when it was packaged), or older than the version
   `vm/image.json` records, even with a file of it missing. A named version
   may go below both;
2. fetches that version's `manifest.json` and `manifest.json.sig`, and
   verifies the signature with its own key **before reading any field**. A
   missing, malformed or wrong-key signature, or a manifest changed after
   signing, is refused (`VmImageError`; no file is downloaded, nothing is
   installed);
3. checks the manifest names that version, a guest protocol this mirab speaks
   and a `min_mirab` it meets;
4. downloads each file into a stage and checks it against the manifest's
   sha256 and size, gzipped and unpacked; nothing is replaced until every file
   checks out (a file that unpacks past its size is stopped at the first
   extra byte), and `vm/image.json` records the version, protocol,
   `min_mirab`, the manifest's sha256 and the key's fingerprint.

A `latest` published more than 14 days ago is installed, with a log line
saying it may be frozen (images are rebuilt daily).

Later VM starts use the installed image offline and ask the bucket nothing.
`prepare` (the control protocol, below) looks for a newer `latest` each time,
and installs it when this mirab can run it. With an image installed it keeps
that image, and logs why, when:

- `latest` can't be reached;
- `latest` names a version **older** than the installed one: a downgrade is
  refused unless that version is asked for by name;
- this mirab can't run `latest` (another guest protocol, or a `min_mirab`
  newer than this mirab).

With nothing installed those last two are errors that say to update mirab
(or name a version it can run). A mirab never moves to an image it can't run,
and an older mirab keeps working on the newest image it installed. At boot
the guest agent handshake below checks the protocol again.

guest.yml writes `min_mirab` from `MIN_MIRAB_BY_PROTOCOL`
(`src/isolation/guest-image.ts`); a row never changes once published, and a
test fails if one does.

Every workflow job that holds a key (guest.yml, release.yml, promote.yml)
runs the Bun `guest-agent/components.json` pins, downloaded and checked
against its sha256 (`scripts/pinned-bun.sh`) and called by its path, never a
Bun already on the runner or from the Actions cache, and gets each key only
in the steps that use it.

An image a mirab release installed before mirab-guest (`vm/image.json` naming
a mirab version) doesn't count: the next `prepare` or VM start installs
mirab-guest's.

### mirab-vz ships with mirab on a Mac

`mirab-darwin-x64.tar.gz` and `mirab-darwin-arm64.tar.gz` carry
`libexec/mirab-vz` (next to `libexec/bun`): the helper release.yml's `vz`
job built for that Mac (staged with its sha256, checked when `package`
fetches it), ad hoc signed with the virtualization entitlement, which the
smoke job checks along with mirab using it. An app that embeds mirab signs it
with its own identity (keeping `vz/mirab-vz.entitlements`). A packaged mirab
uses it and never downloads mirab-guest's `mirab-vz`, which the image keeps
for a mirab that ships none (a checkout, the npm library); isolation.json's
`vm.vz` default is that file, then `<config dir>/vm/mirab-vz`, then
`mirab-vz` on PATH. `mirab image pull macos` runs it without checking it
against `vm/image.json` (the signer changes its bytes; the archive is what
vouches for it).

The macOS guest agent (`mirab-guest-agent`, darwin-arm64) stays in the
image: it runs inside macOS guests, not on the host, so the host app has
nothing to sign, and the signed manifest covers its sha256.

When the image cannot be fetched (offline, none published for this
platform, or refused), `mirab spawn --vm` fails with the reason, since it never runs an
agent on the host; `mirab runner` falls to the next tier the floor allows
(`container`, then `host`, never `none`) and says so in its log line:

```
isolation: container (oci), requested by flag (vm image unavailable, fell back to container: could not fetch …)
```

Nothing is downloaded when isolation.json points `vm` at your own kernel and
rootfs, when `vm/image.json` is a local build (`bun run vm:image`), or when
the host cannot run the backend anyway (no Firecracker, `/dev/kvm` or
`mke2fs`; a Mac without a hypervisor). Firecracker comes with the Linux x64
package (above).

## Build it yourself

On an x86_64 Linux host with `/dev/kvm`, Firecracker (the bundled one or your
own), `mke2fs` and Docker
(BuildKit), from a checkout of the mirab version you run:

```sh
bun run vm:image                         # writes ~/.config/mirab/vm/
bun run vm:image --config-dir <dir>      # or another mirab config directory
```

It writes:

| file | what |
|---|---|
| `vm/vmlinux` | mirab's kernel (version and sha256 pinned in `guest-agent/components.json`, built with `guest-agent/kernel-x86_64.config`, Landlock and seccomp filters for sandboxes in the guest): the same compile Intel Macs boot as `bzImage` under vz |
| `vm/rootfs.ext4` | `guest-agent/rootfs.Dockerfile` (one recipe for every platform): Ubuntu 24.04 (pinned by OCI image digest) with bash, git, curl, python3, ripgrep, Node and Bun (pinned by sha256 in `guest-agent/components.json`), Claude Code and Codex (below), plus the guest agent compiled from this checkout |
| `vm/image.json` | protocol, agent version, commit and sha256 of both files |

and, if `isolation.json` has no `vm` block yet, adds `"vm": {}`. With no
`kernel`/`rootfs` in that block, mirab uses `vm/vmlinux` and `vm/rootfs.ext4`.
If the block names other files, the script says so and leaves it alone.

The mke2fs step uses a fixed UUID, hash seed and timestamp, so the same tree
packs to the same bytes; apt packages still follow the Ubuntu mirror.

### The agent CLIs

Claude Code and Codex install the way their makers ship them: their own npm
packages (`@anthropic-ai/claude-code`, `@openai/codex`), each with its
launcher and its per-platform package (Codex's carries `codex`,
`codex-code-mode-host`, `rg` and `bwrap` side by side). Nothing is copied out
of a release archive by hand. Each tool is a small package directory,
`guest-agent/tools/<name>/`: a `package.json` naming the exact version and a
`bun.lock` pinning every package it pulls in, for every platform (os, cpu and
libc), by the registry's sha512. The image build runs
`bun install --frozen-lockfile --production --ignore-scripts` there into
`/opt/tools/<name>` (one layer per tool):

- `/usr/local/bin/claude` links to Claude Code's native binary (Bun links it
  itself; the package's postinstall, which would copy it over a stub, never
  runs);
- `/usr/local/bin/codex` runs Codex's JS launcher with the image's Bun, which
  execs the native `codex` (APS 29 §3: Bun, not Node).

No install script runs, twice over: each `package.json` has
`"trustedDependencies": []` (without the field, Bun would run the scripts of
packages on its built-in list), and the install says `--ignore-scripts`.
Neither CLI updates itself: `/etc/claude-code/managed-settings.json` sets
`DISABLE_AUTOUPDATER=1` for every Claude Code session, and
`/etc/codex/config.toml` sets `check_for_update_on_startup = false` (Codex
reads it even with `--ignore-user-config`).

`guest-agent/components.json` lists each tool's version and every package in
its lockfile with its integrity. `bun scripts/guest-components.ts --check`
refuses: a `package.json` without `trustedDependencies` or naming another
version; a lockfile made for another `package.json`, without `libc` where one
platform has two builds, or holding anything but the tool's package and the
platform packages it names; an inventory list that differs from the
lockfile; and a Dockerfile step that doesn't install from the lockfile this
way. To update a tool, bump the version in its `package.json`, run
`bun install --lockfile-only` there with the inventory's pinned Bun, and copy
the lockfile's packages into its entry. `scripts/check-updates.ts` does all
three for its update PRs, relocks every tool when the pinned Bun moves, and
lists in the PR the packages a relock added or removed and those that declare
install scripts.

Every rootfs build (`scripts/build-vm-guest.sh`) then checks the image:

- `--check-installed`: the packages under `/opt/tools/*/node_modules` are
  exactly each lockfile's for this platform (a platform package that 404'd is
  only a warning to Bun; a lockfile without `libc` installs the musl build
  too);
- `guest-agent/tools-check.sh`, with no network, as the runtime user: each
  CLI's version, `claude doctor` and `codex doctor` (own build, no
  self-update), then one real tool call each with Ava's flags against a
  stand-in model API on 127.0.0.1. The stand-in asks for `cat nonce.txt`, a
  fresh nonce comes back through Claude Code's Bash tool and through Codex's
  exec tool in its code-mode host, and the stand-in reads it in the tool's
  result. No account and no secret.

The vm-linux CI job runs the same script inside a task VM. That is CI's
check: no sign-in goes into CI. A real, signed-in task through each CLI runs
only on a person's own machine, with their own sign-ins (Ava's opt-in live
test).

Each mirab-guest version's `components.json` adds `ubuntu.installed`: every Ubuntu
package in each architecture's image (`x64`, `arm64`) with its version, from
`dpkg-query` at build (`scripts/build-vm-guest.sh` writes `dpkg.tsv`).

## macOS (`vz`)

Used when `<config dir>/isolation.json` has a `vm` block; without one, `--vm`
on macOS refuses (Multipass is not available in mirab yet). The
Virtualization.framework backend boots a guest built for the Mac's own
architecture by `scripts/build-vm-guest.sh <dir>` (docker or Colima): an arm64
`Image` on Apple silicon, an x86_64 `bzImage` on Intel Macs. It compiles the
same guest agent from this checkout, so the handshake below applies to both.

On an Intel Mac (proven on a 2020 iMac, i9, macOS 26):

```sh
scripts/build-vz-helper.sh <bin>/mirab-vz            # x86_64, ad hoc signed; prints ok
scripts/build-vm-guest.sh <dir>                       # mirab-guest-agent, rootfs.ext4, bzImage
```

```json
{ "vm": { "vz": "<bin>/mirab-vz", "kernel": "<dir>/bzImage", "rootfs": "<dir>/rootfs.ext4" } }
```

The x86_64 kernel must be relocatable (`CONFIG_RELOCATABLE`, in
`guest-agent/kernel-x86_64.config`): the framework places the kernel itself,
and one built for a fixed address fails with "Internal Virtualization error"
before it runs. Paths in `isolation.json` are absolute (`~` is not expanded).
The build script copies files in and out of docker instead of mounting them,
because Colima only shares `$HOME` with its VM.

## Version handshake

Automatic sync protects host Git metadata and retains incomplete work instead
of deleting it at exit. See [the support and recovery matrix](ISOLATION-SUPPORT.md)
for the current interactive-mode gaps and real-agent rehearsal requirements.

The CLI and the guest agent share one protocol number,
`src/isolation/guest-protocol.json` (the agent compiles it in). On boot the
host (Firecracker or vz) pings the agent; the reply carries the agent's protocol and version, and
any difference stops the VM before the session starts:

```
--vm failed: The guest image /home/me/.config/mirab/vm/rootfs.ext4 is outdated:
its mirab-guest-agent (no version, before 0.2.0) speaks protocol 1, this mirab
needs 2. Rebuild the guest image from a mirab checkout at this version:
`bun run vm:image` (docs/VM.md).
```

Bump the number with any new guest op. Protocol 1 was ping, pty, put and
exec; protocol 2 added list and get (`mirab sync`).

## Live VM tests

The tests that boot real VMs (`src/**/*.e2e.test.ts`) run the same way on
both backends: point `TEST_VM_CONFIG_DIR` at a config directory whose
`isolation.json` has a `vm` block (vz on a Mac, Firecracker on Linux).

```sh
TEST_VM_CONFIG_DIR=<dir> bun test src/dev.e2e.test.ts src/dev-sync.e2e.test.ts
```

CI runs them under Firecracker on Linux (`.github/workflows/ci.yml`, job
`vm-linux`), with the guest built from the checkout.
