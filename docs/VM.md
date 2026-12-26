# microVM guest image

`mirab spawn --vm`, agent sessions and CI runners (docs/RUNNERS.md) boot a microVM from a
kernel, a base ext4 root filesystem holding `mirab-guest-agent` and
`/init-mirab.sh` (each VM boots its own copy), and one read-only layer per
tool (Bun, Claude Code, Codex), each attached as a disk of its own. All of it
comes out of this repository.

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
| `linux-x64` (Firecracker) | `vmlinux`, `rootfs.ext4`, the layers | `host-linux-x64`: `bun scripts/vm-release.ts build x64` (one kernel compile gives this `vmlinux` and darwin-x64's `bzImage`; one x64 base and set of layers serves both) |
| `darwin-x64` (vz) | `bzImage`, `rootfs.ext4`, the layers, `mirab-vz` | the same x64 build; `host-macos-x64`: `scripts/build-vz-helper.sh` (ad hoc signed) |
| `darwin-arm64` (vz) | `Image`, `rootfs.ext4`, the layers, `mirab-vz`, `mirab-guest-agent` | `host-macos-arm64`: `bun scripts/vm-release.ts build arm64` (Colima), `scripts/build-vz-helper.sh`, the macOS guest agent |

### A base plus one layer per tool

A version is not one image (APS 29 §1-2). It is:

- **the base**: the kernel, and `rootfs.ext4` (Ubuntu and its packages, Node,
  the guest agent, init, the users). It holds no agent CLI and no Bun;
- **one layer per tool**: `bun`, `claude`, `codex`. Each is a squashfs image
  (zstd), read-only by format, holding exactly that tool's install
  (`/opt/tools/<name>`) and nothing of the base. The manifest lists each with
  its name, the tool's version, its file, sha256, size, and the layers it
  needs beside it (`codex` requires `bun`: its launcher runs on Bun; `claude`
  is a native binary and requires none).

Sizes, x64, as built on 2 Dec (Bun 1.4.5, Claude Code 2.1.331, Codex 0.173.0):

| file | download | on disk | holds |
|---|---|---|---|
| kernel (`bzImage` / `vmlinux`) | 3.7 / 4.5 MiB | 3.8 / 19.1 MiB | mirab's kernel |
| base `rootfs.ext4` | 131.6 MiB | 3 GiB image, 432 MB used (installed sparse) | Ubuntu, Node, guest agent, init |
| layer `bun` | 44.2 MiB | 44.2 MiB | 102 MiB of files |
| layer `claude` | 156.4 MiB | 156.4 MiB | 380 MiB of files |
| layer `codex` (requires `bun`) | 135.0 MiB | 135.0 MiB | 404 MiB of files |
| **everything** | **471 MiB** | | |
| base, `bun` and `codex` only | 315 MiB | | |

squashfs, not ext4, for the layers: an ext4 image would be the size of its
files (bun 102 MiB, claude 380 MiB, codex 404 MiB) on disk and need gzip on
top for the download; squashfs is both the download and the installed file
at about 40% of that, has no write path at all, and has no free space or
timestamps to pad, so the same files give the same image byte for byte (two
builds here gave the same three sha256s). The cost is two kernel options
(`CONFIG_SQUASHFS`, `CONFIG_SQUASHFS_ZSTD`) and decompressing on first read: a
cold `claude --version` or `codex --version` takes about 0.3 s in a VM, 20 ms
after that.

**Every file is published under the sha256 of its own bytes**
(`blobs/<sha256>/<name>`), and a version's manifest names the files it is
made of. guest.yml builds only what changed: each entry carries `inputs`, the
sha256 of everything the file was built from (a layer: its stage of
`guest-agent/layers.Dockerfile`, Bun's version and sha256, the tool's
`package.json` and `bun.lock`, and the commands that pack it; the base: its
Dockerfile and build args, init, `layers.sh`, the guest agent's source; the
kernel: its config and pinned source), and a file whose inputs are the
published latest's keeps that version's entry, same bytes, same address
(`scripts/vm-release.ts inputKeys`, `keptEntries`). "Kept" means not packed
and not uploaded: every layer's stage is still installed on each run, on the
base that run built, and `tools-check.sh` runs against that fresh install;
only `mksquashfs` and the upload are skipped. The base is rebuilt on
every run for today's Ubuntu packages, and published again only when its
inputs or its installed package versions changed. So when Codex ships a new
version, the next mirab-guest names one new file, and a machine that updates
downloads the codex layer (135 MiB today) and nothing else.

**In a VM** the host attaches the base as the root disk (a copy of its own,
as before) and each layer as one more virtio disk, read-only (`mirab-vz
--disk`, a read-only Firecracker drive): the same file for every VM, never
copied and never written. The guest's init (`guest-agent/layers.sh`) takes
every disk after the root that starts with squashfs's magic, mounts it, reads
the layer's name from it (`.mirab/name`), and puts an overlay over it at
`/opt/tools/<name>` whose upper is a tmpfs directory in `/run`: a program
that writes under `/opt/tools/<name>` writes to memory that goes with the
VM, and the layer itself can't be written from inside (the filesystem has no
write path, the device is read-only, and so is the file on the host side).

Then it links what the layer names, and **a layer only adds; it never
replaces anything of the base**:

- `.mirab/bin/<cmd>` becomes `/usr/local/bin/<cmd>` only when no command of
  that name exists anywhere on the base's PATH. So never
  `mirab-guest-agent` (refused by name as well), never `git` or `sh`, never
  another layer's command, and no hidden or odd name;
- `.mirab/etc/` becomes `/etc/<the layer's name>` (one link), only when the
  base has no such path: `/etc/codex` for codex's `config.toml`, `/etc/claude`
  for Claude Code's `managed-settings.json` (which Claude Code reads as
  `/etc/claude-code`: the base names `/etc/claude` that too). A layer can put
  nothing else in `/etc`: not a file directly in it, not a file in a
  directory the base has.

What is refused is said on the console and left out; boot goes on, and the
image build fails on it. Both are tested: `scripts/guest-layers-sh.test.ts`
runs the script against hostile layers, and every image build runs
`guest-agent/layers-check.sh` in the assembled guest (a layer after the
guest agent, `git`, `sh`, another layer's `bun` and `codex`, `/etc/passwd`
and `/etc/ssl`; the base must come out unchanged). A layer describes itself,
so the base knows no tool by name (but for `/etc/claude-code`), and a new
tool is a new layer with no new base.

Nothing is guessed about a disk. A layer is a disk that starts with
squashfs's magic, and nothing else is tried as one; the Firecracker work
drive is the ext4 disk labelled `mirab-work` (the host labels it), found by
that label, and when it won't mount the virtio-fs workspace is still tried.
A layer that doesn't mount is an `ERROR` line on the console, and then the
VM start fails on the host: after the guest agent answers, mirab reads the
list of layers the guest mounted, and a layer it attached that isn't there
stops the VM with its name (`the guest did not mount the tool layer codex:
…`), rather than a task finding no `codex` later.

**Which layers a VM gets:** every layer installed on the machine. Attaching
one costs nothing until it is read, and a task's program may call another
tool. What decides is which layers are *installed* (next section): a `task`
names its `program`, and a program that is a layer of the installed image
but not on this machine yet (`codex`, with the `bun` it requires) is
fetched before its VM starts; a program that is no layer (`sh`, `git`) needs
nothing. `mirab dev` asks for `bun` (the agent's loop runs on it) and `mirab
spawn --vm <agent>` for the agent's layer the same way. The control
protocol's `task` is unchanged.

It lives in the same bucket as mirab's releases, under its own prefix
(`mirab-releases`, APS 12; mirab's own directories are version numbers, so
nothing collides):

```
https://mirab-releases.addisresearch.com/mirab-guest/
  protocol-<N>/latest.json           {"name":"mirab-guest","version":"v2026-12-02-1796225574"}:
                                     the newest image for guest protocol N (what a mirab follows)
  latest.json                        the newest image of all (for people and the site)
  released/<lms key>/<version>/      every manifest the signer signed, with both signatures,
                                     recorded before any upload (published or not), per LMS key
  signed-<lms key>.json              {"version","leaf"}: that key's newest record (only ever a
                                     higher leaf), where the signer reads the last leaf released
  <version>/manifest.json            name, version, protocol, min_mirab, commit, published_at;
                                     per platform: kernel, rootfs, vz, agent and `layers`
                                     (name, version, requires), each with file, sha256, size,
                                     unpacked sha256 and size, and inputs; and the sha256
                                     of components.json
  <version>/manifest.json.sig.lms    the manifest's LMS signature (SP 800-208, SHA-256/192)
  <version>/manifest.json.sig.mldsa87  its ML-DSA-87 signature (FIPS 204); both required
  <version>/components.json          guest-agent/components.json plus each base's Ubuntu packages
  blobs/<sha256>/<name>              every file, under the sha256 of its bytes: `<name>.gz`
                                     (kernel, rootfs, vz helper, macOS guest agent) or
                                     `<name>.sqfs` (a layer, as it is). Shared by every
                                     version that names it; never rewritten
```

One signed manifest per version: it covers the base and every layer.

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

### Signing mirab-guest

Every manifest carries two signatures, and mirab requires **both**: post-quantum
only, with no Ed25519 and no fallback (addiscorp/aps#29, Sami 3 Dec, following
NSA CNSA 2.0; as Cloudflare puts it, vulnerable algorithms are turned off, not
kept beside, so nothing can be downgraded):

| file | scheme | sizes |
|---|---|---|
| `manifest.json.sig.lms` | LMS, `LMS_SHA256_M24_H20` with `LMOTS_SHA256_N24_W4` (NIST SP 800-208; RFC 8554 with the SHA-256/192 sets of RFC 9858). One tree, not HSS. | public key 48 bytes; signature 1740 bytes; 2^20 = 1,048,576 signatures per key |
| `manifest.json.sig.mldsa87` | ML-DSA-87 (FIPS 204), pure mode, empty context | public key 2592 bytes; signature 4627 bytes |

Each file is one line: the base64 of the raw signature of `manifest.json`'s
exact bytes (RFC 8554 §5.4's LMS signature; FIPS 204's ML-DSA signature
encoding), and a newline.

**Verification (mirab).** The public keys are constants in mirab's source,
`GUEST_PUBLIC_KEYS` in `src/isolation/guest-keys.ts`, each the base64 of the
raw key (the RFC 8554 §5.3 LMS public key; the FIPS 204 ML-DSA-87 public key).
mirab fetches `manifest.json` and both signature files and checks both
(`verifyGuestSignatures`) **before reading any field**. LMS is checked by
mirab's own verifier (`src/isolation/lms.ts`, RFC 8554 Algorithms 4b and 6a;
it holds no secret and is a few hundred hashes), tested against RFC 8554
Appendix F and RFC 9858 Appendix A.1 and against signatures pq-sign made with
an H20 key. ML-DSA-87 is `@noble/post-quantum` 0.7.1 (pinned exactly, with
its integrity in `bun.lock`). A key of another parameter set or length is no
key, and a signature of another set than its key's is refused.

A packaged mirab stamps the sha256 of each raw public key in
`lib/release.json`, and `scripts/package.sh` refuses to package a source
whose keys aren't usable:

```json
"guest_keys": { "lms": "<sha256 of the LMS key>", "mldsa87": "<sha256 of the ML-DSA-87 key>" }
```

The stamp is a self-check of the archive (the keys are in the same
archive's source); what pins the keys is pinning the archive (an app that
ships mirab, by its sha256). A `lib/release.json` that is empty, cut short,
unreadable, malformed, that names other keys than the source holds, or that
still names the Ed25519 key (`guest_key`) is damaged: every VM image is
refused, installed or not, with "this mirab's release stamp is damaged (…);
reinstall mirab" (`readStamp`, `VM_STAMP_DAMAGED`). The release smoke job
imports the shipped `image.ts` with the archive's own Bun and checks the
stamp and its `mirab-vz` (`scripts/check-packaged.ts`).

The install record (`vm/guest.json`) names the keys it verified with
(`key`: one id for the pair, `guestKeysId`). An image installed under other
keys, including every image installed under the Ed25519 key before this, is
not used, and is fetched again once. Rotating the keys is a mirab release
with the new keys.

**Signing (pq-sign, on our signer only).** `tools/pq-sign` is a small Rust
binary: LMS written from RFC 8554 and SP 800-208 (`src/lms.rs`; checked byte
for byte against RFC 9858 A.1's SHA-256/192 vector and RFC 8554 F's test case
2, keys and signatures, and by hbs-lms's verifier as a second
implementation), ML-DSA-87 from AWS-LC (`aws-lc-rs` 1.19.0, statically
linked, so the binary needs nothing but macOS). It was not taken from a
crate because none does SHA-256/192 correctly: hbs-lms 0.1.1 writes the
SHA-256/256 type codes into SHA-256/192 keys and signatures and, with its
aux data, computes a wrong public key at n = 24; RustCrypto's
`lms-signature` has no SHA-256/192.

```
pq-sign keygen
pq-sign sign                            stdin: the envelope below; stdout: JSON
pq-sign verify <manifest.json> [--sig-dir DIR]
pq-sign status
pq-sign version
```

The paths are built in: the keys in `/Volumes/pq-signer/keys`, the LMS
state at `/Volumes/pq-signer/state/lms.state`. **`sign` takes no argument
at all** (any argument is refused), so nothing that may run it can name
another key or state. Only a test build (`--features test-root`, never the
release binary; `pq-sign.yml` checks `version` says
`root /Volumes/pq-signer`) reads another root, from `PQ_SIGN_TEST_ROOT`, and
lets `keygen` make small trees (`--test-lms-height`).

`sign`'s envelope, on stdin, one line each (base64 as one word; at most 16
MiB in all, more is refused, never cut short):

```
manifest <base64 of the manifest's exact bytes>                        exactly once
published <base64 of a released manifest> <base64 of its LMS signature>   once per leaf already released
none-published                                                         instead, only for a key that has never signed
```

and on stdout one line of JSON:
`{"lms":"<base64>","mldsa87":"<base64>","leaf":<q>,"lms_key":"<sha256 of lms.pub>"}`.

- `keygen` writes `lms.key`, `lms.pub`, `mldsa87.key`, `mldsa87.pub` into the
  key directory (made 0700; every file 0600) and a new `lms.state` (next leaf
  0); it refuses if any of them exists. It prints only the public keys
  (base64) and their sha256, for `guest-keys.ts`. `lms.key` is u32 LMS type
  ‖ u32 LM-OTS type ‖ I (16 bytes) ‖ SEED (24 bytes), the private elements
  derived as in RFC 8554 Appendix A; `mldsa87.key` is the 32-byte FIPS 204
  seed ξ. It computes the whole tree once: about a minute on 20 cores.
- `sign` computes the tree again from `lms.key` for each signature (nothing
  else is kept; about 45 s), checks that it gives `lms.pub`, and verifies
  both signatures before it prints them.

**The LMS state is what keeps a one-time key from being used twice.**

- `lms.state` (text: `pq-sign lms state v1`, the sha256 of the `lms.pub` it
  belongs to, and the next leaf) moves only forward. Before any signature
  exists, the next leaf is recorded: written to a new file, fsync'd, renamed
  over the old one, and the directory fsync'd. A crash can burn a leaf; it
  can never hand one out twice.
- An exclusive lock (`lms.state.lock`, flock) is held for the whole of a
  signing; a second signer is refused at once. guest.yml also runs one sign
  job at a time across workflows (concurrency group `mirab-signer`, never
  cancelled).
- **Every released leaf is public, in a ledger per LMS key.** guest.yml's
  `record` job writes each signed manifest and both its signatures to
  `mirab-guest/released/<LMS key>/<version>/` (the key's sha256) and points
  `mirab-guest/signed-<LMS key>.json` (`{"version","leaf"}`) at it, before
  anything of the version is uploaded and whatever happens after. It runs
  whenever the sign job produced a signature (`always()` and the job's
  `leaf` output, not its result: a sign job that failed or was cancelled
  after signing is recorded too), retries each upload three times, and
  never moves the pointer to a lower leaf (an older run re-run). Publish
  waits for it. Keyed by the LMS key, a rotated key starts a ledger of its
  own and is never blocked by the old one's.
- What can still leave a leaf unrecorded: a run force-cancelled between the
  sign and record jobs, the record job failing all three tries (it goes red:
  "Re-run failed jobs" on that run records it), or GitHub losing a job's
  outputs. A leaf reused from one of those would also need the signer's
  state rewound, which the custody below rules out.
- **Rewind detection.** Before signing, the sign job fetches what this key
  has already released: `signed-<LMS key>.json`'s record, and the record of
  the protocol's `latest.json` when this key signed it, each manifest with
  its `.sig.lms`, into the envelope. The pointer missing while latest has a
  record under this key is a lost ledger: the job stops. pq-sign verifies each with
  its own LMS key, reads the leaf it used, and refuses unless its state's
  next leaf is past every one: a state restored from a backup, copied or
  edited is caught there. `none-published` is believed only of a key that
  has never signed (its next leaf is 0): once it has, a record that went
  missing (a 404) is an error, not "nothing published".
- A missing state is refused, never started again at 0; a state for
  another key, or damaged, is refused; a private key file others can read is
  refused. Nothing is spent on a refusal.
- When all 2^20 leaves are used, `sign` says the key is exhausted; below
  10,000 left it warns. At one image an hour that is over a century.
- `scripts/pq-sign-revert.mjs` turns each of these off in turn and requires
  its test (`tools/pq-sign/tests/cli.rs`) to fail.

**Key custody.**

- Both private keys are generated on our dedicated signing machine
  (`[simien]`, macOS, Apple silicon) by `pq-sign keygen`, on its own APFS
  volume (`/Volumes/pq-signer`, owned by user `pq-signer`, excluded from Time
  Machine), and never leave it: never uploaded, never a GitHub secret (an
  upload travels over TLS with an elliptic-curve key exchange), never
  printed.
- **No backups of the LMS state, or of the keys.** A restored state is a
  rewound state, and a rewound LMS state reuses one-time keys, which can let
  anyone forge signatures. The machine and its volume are the only copy.
- **Losing the machine (or the volume, or the state) means rotation:**
  `pq-sign keygen` on a new signer, the new public keys in
  `src/isolation/guest-keys.ts`, a mirab release, and a new guest protocol if
  older mirabs would follow the same pointer. Installed images are fetched
  again once by the new mirab.
- **The runner's user is not the key owner.** The signer runs guest.yml's
  `sign` job as a GitHub runner in group `signer` (label `mirab-signer`),
  under its own user, which can't read `/Volumes/pq-signer` and is not an
  admin. The group admits repository addiscorp/mirab only, and only the
  workflow `addiscorp/mirab/.github/workflows/guest.yml@refs/heads/main`: a
  workflow edited on another ref, or one from a fork, can't reach it. The job
  also needs environment `guest-release` (main only).
- **One sudoers rule, one command.** The runner's user may run exactly
  `/usr/local/libexec/pq-sign sign` with no arguments, as `pq-signer`:

  ```
  Defaults!/usr/local/libexec/pq-sign env_reset
  <runner user> ALL = (pq-signer) NOPASSWD: /usr/local/libexec/pq-sign sign
  ```

  With no wildcard, `sign` matches exactly that one argument and nothing
  after it (sudoers(5); `""` would mean "no arguments" only as the whole
  argument list, so `sign ""` would match nothing and every signing would
  fail). `env_reset` must stay on, and no `SETENV`: it keeps the runner's
  environment, AWS-LC's CPU-feature overrides (`OPENSSL_armcap`) among it,
  away from pq-sign.

  The job runs `sudo -n -u pq-signer /usr/local/libexec/pq-sign sign <
  envelope > sigs.json`. A job that did reach the runner could at most ask
  for a signature through pq-sign, which keeps the state right; it can never
  read the keys or point pq-sign at another state. The job holds no secret
  and no R2 key: the manifest's bytes come from the `manifest` job's
  outputs (checked against its sha256), the signatures leave as the job's
  own outputs, and no file is shared between the two users. The publish job
  then checks both with the keys in mirab's source before anything of the
  version is uploaded, and again on the bytes read back from the bucket.
- **pq-sign itself.** Infra installs it root-owned at
  `/usr/local/libexec/pq-sign`, as the bytes `tools/pq-sign/release.json`
  pins by sha256; the sign job checks that before it signs. `pq-sign.yml`
  builds it on main
  (`https://mirab-releases.addisresearch.com/pq-sign/v<version>/pq-sign-darwin-arm64`,
  never rewritten). Before a sha256 is pinned, Sami builds the same commit on
  the signer with the same command (rustup's cargo; `tools/pq-sign/
  rust-toolchain.toml` pins the toolchain, and the paths are remapped) and
  the two sha256s must match; a difference is explained first.
- SP 800-208 §8.1 expects LMS keys to be generated and used inside a FIPS
  140 level 3 hardware module; a dedicated machine is not that, and is the
  gap if we ever need validation.

**Why protocol 4.** A mirab from before this checks one Ed25519 signature and
can't verify these, so the first image signed this way is guest protocol 4,
behind its own pointer (`protocol-4/latest.json`, minimum mirab 0.2.3). The
protocol-2 and protocol-3 pointers stay on their last images, untouched, so
every mirab already installed keeps finding the newest image it can verify
and run; it moves to protocol 4 when it updates. A protocol-4 mirab never
takes a protocol-3 image (it can't verify it).

### What mirab does with it

On first VM use (`--vm`, `--isolation vm`, a job or host default asking for
`vm`) mirab, showing progress:

1. reads `protocol-<its guest protocol>/latest.json` (or uses the version it
   was told to: `prepare`'s `version`, `prepareVm` / `ensureVmImage`
   `version`, for a fixed setup or a rollback). A pointer is refused when it
   names a version older than this mirab's floor (`GUEST_FLOOR`, raised by
   hand to retire an image, or the release's stamped `guest_floor`, the
   verified latest when it was packaged), or older than the version
   the record names, even with a file of it missing. A named version
   may go below both;
2. fetches that version's `manifest.json`, `manifest.json.sig.lms` and
   `manifest.json.sig.mldsa87`, and verifies both signatures with its own keys
   **before reading any field**. Either signature missing, malformed or made
   by another key, or a manifest changed after signing, is refused
   (`VmImageError`; no file is downloaded, nothing is installed);
3. checks the manifest names that version, a guest protocol this mirab speaks
   and a `min_mirab` it meets;
4. works out what to have installed: the base files, and the layers asked
   for. That is every layer by default; with `programs` (`prepare` and
   `image_info`'s field, `ensureVmImage`'s option), the named tools' layers,
   each with the layers it requires, plus every layer installed already (an
   update never takes a tool away);
5. downloads **only the files the store lacks**, each into a stage, and
   checks each against the manifest's sha256 and size, as downloaded and
   unpacked (a `.gz` is gunzipped; a layer is installed as it is). A file
   that unpacks past its size is stopped at the first extra byte. A layer
   gets every check a kernel does;
6. installs with one rename (below), and `vm/guest.json` records the
   version, protocol, `min_mirab`, the manifest's sha256, the keys' id,
   and each file's sha256, size and place in the store.

#### Installed files, and switching versions

```
<config dir>/vm/
  guest.json              the record: the one pointer. It names the version and, for
                          each role and layer, its file in the store
  store/<sha256>/<name>   every installed file, under the sha256 of its unpacked
                          bytes (store/3f…/rootfs.ext4, store/9a…/codex.sqfs),
                          read-only
  image.json, vmlinux, rootfs.ext4
                          a mirab from before the layers (guest protocol 2) keeps
                          its record and its flat files here; so does a hand build
```

A file enters the store once, by a rename after it verified, under a name no
other content can have, and is never written again. Installing a version
downloads what the store lacks, renames those files in, then replaces
`guest.json` with one rename: before it, every VM start reads the old record
and gets the old kernel, rootfs and layers; after it, the new ones. No VM
start sees a mix, and nothing a running VM has attached changes: its root
disk is its own copy, and its layers are files the new version either still
uses or no longer names. Files the new record doesn't name stay until the
install *after* it, for a VM that read the old record a moment before the
switch and is still opening them; a file removed while a VM has it open
stays readable until that VM ends.

So an update never touches a running VM, and a task can start while
`prepare` installs: its VM start finds the installed image and returns at
once, without waiting for the download or its lock. An embedding app does
not need to hold tasks back during an update.

A process that starts VMs for longer than two installs must not keep the
paths it read at its start. `mirab runner serve` reads the installed image
again for each job (`refreshVm`): its kernel and layers for the VM, and its
base rootfs for the runner image, which is built from that base and cached
under its identity. So after an update that changes the base, the next job
builds (once) and boots a runner image on the new base; an update that
changes only a tool layer reuses the runner image it has.

**A VM start trusts an installed file by its size; `prepare` reads every one
again.** Each `prepare` re-hashes the installed files (about 770 MB on
disk; 8 s on an Intel iMac) against the record. A file that is not what was installed is named
in a `prepare_log` line, removed and fetched again, whatever `programs`
says. A version is also immutable on this side: when a layer is added to an
installed version, the manifest fetched must be the one that version was
installed from (its sha256), or the install is refused.

**The layers go with the rootfs, however `isolation.json` names it.**
- `vm` defaults (`kernel`, `rootfs`, `layers`) are read from `guest.json`
  once per VM start.
- One of mirab's flat names in this config dir (`<config dir>/vm/vmlinux`,
  `vm/rootfs.ext4`) means the installed image's file, wherever it is now:
  a `vm` block written when images were flat boots the installed image,
  whole, with its layers.
- A rootfs named by path that is an image mirab installed or built, in any
  config dir (`<other dir>/vm/rootfs.ext4`, or a store file), gets that
  image's layers from the record beside it.
- Only a rootfs of your own gets none: name them in `vm.layers`
  (`[{"name", "path"}]`), or its VMs have no `bun`, `claude` or `codex`.

**A mirab from before the layers on the same config dir** (an app rolled
back, an older CLI beside a newer app) keeps working. It reads and writes
only `image.json` and its flat files, which this mirab never writes; this
mirab keeps its record in `guest.json`. So:
- this mirab boots the one-rootfs image that mirab installed (protocol 2;
  its guest agent answers the same way), offline, until `prepare` installs
  the layered one beside it;
- the old mirab then still finds its own image, starts VMs offline, and
  prepares from `protocol-2/latest.json` as before;
- the old image goes (record and files together) when this mirab installs
  its *next* version, and only if `image.json` is still the record this
  mirab replaced. If the old mirab has installed since, its image is left
  alone for good. An old mirab that comes back after its image went finds
  nothing installed and fetches protocol 2's latest again.

A `latest` published more than 14 days ago is installed, with a log line
saying it may be frozen (images are rebuilt daily).

Later VM starts use the installed image offline and ask the bucket nothing
(unless the VM's program is a layer this machine lacks: that layer of the
installed version is fetched first, and the image never moves to a newer
version on a VM start).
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
| `vm/rootfs.ext4` | the base, `guest-agent/rootfs.Dockerfile` (one recipe for every platform): Ubuntu 24.04 (pinned by OCI image digest) with bash, git, curl, python3, ripgrep and Node (pinned by sha256 in `guest-agent/components.json`), plus the guest agent compiled from this checkout. No agent CLI and no Bun |
| `vm/layers/<name>.sqfs` | one layer per tool, `guest-agent/layers.Dockerfile`: `bun` (pinned by sha256), `claude` and `codex` (below), each a read-only squashfs image of `/opt/tools/<name>` |
| `vm/image.json` | protocol, agent version, commit, the sha256 of each file, and the layers to attach |

and, if `isolation.json` has no `vm` block yet, adds `"vm": {}`. With no
`kernel`/`rootfs` in that block, mirab uses `vm/vmlinux` and `vm/rootfs.ext4`
and attaches the layers `vm/image.json` lists.
If the block names other files, the script says so and leaves it alone.

The mke2fs step uses a fixed UUID, hash seed and timestamp, so the same tree
packs to the same bytes; apt packages still follow the Ubuntu mirror. A
layer is packed root-owned, with every time 0 and its files in name order,
so the same install gives the same image, byte for byte. The tools that
pack (`mke2fs`, `mksquashfs`, `tar`) are pinned in the script: Alpine by
digest and each package by version, so that holds from run to run; moving
one is an edit there, and it changes the keys of the files it packs.

`scripts/build-vm-guest.sh <dir>` is the one recipe behind it and behind
guest.yml. `MIRAB_GUEST_PARTS` chooses which files it writes (`rootfs`,
`kernel` and layer names); whenever the base or a layer is built it also
puts the whole guest together in docker as a VM has it (the `assembled`
stage: the base, every layer at `/opt/tools/<name>`, linked by the same
`layers.sh` init runs) and runs the checks below on that.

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
`/opt/tools/<name>`, each tool in its own stage of
`guest-agent/layers.Dockerfile`, and that directory becomes the tool's
layer. Each layer names its own command and settings (`.mirab/`), which
init links when the layer mounts:

- `/usr/local/bin/claude` → the layer's `.mirab/bin/claude`, a link to Claude
  Code's native binary (Bun links it itself; the package's postinstall, which
  would copy it over a stub, never runs);
- `/usr/local/bin/codex` → the layer's `.mirab/bin/codex`, which runs Codex's
  JS launcher with the Bun layer's Bun, which execs the native `codex` (APS 29
  §3: Bun, not Node). So the `codex` layer requires `bun`;
- `/usr/local/bin/bun` → the `bun` layer's `.mirab/bin/bun`.

No install script runs, twice over: each `package.json` has
`"trustedDependencies": []` (without the field, Bun would run the scripts of
packages on its built-in list), and the install says `--ignore-scripts`.
Neither CLI updates itself: `/etc/claude-code/managed-settings.json` sets
`DISABLE_AUTOUPDATER=1` for every Claude Code session, and
`/etc/codex/config.toml` sets `check_for_update_on_startup = false` (Codex
reads it even with `--ignore-user-config`). Each file is its layer's own
(`.mirab/etc/`), linked as `/etc/<layer name>` with the layer: `/etc/codex`,
and `/etc/claude`, which the base also names `/etc/claude-code`.

`guest-agent/components.json` lists each tool's version and every package in
its lockfile with its integrity. `bun scripts/guest-components.ts --check`
refuses: a `package.json` without `trustedDependencies` or naming another
version; a lockfile made for another `package.json`, without `libc` where one
platform has two builds, or holding anything but the tool's package and the
platform packages it names; an inventory list that differs from the
lockfile; a `layers.Dockerfile` stage that doesn't install from the lockfile
this way, name its layer, or reach the `assembled` stage; Bun or a tool that
isn't a layer (`"layer": {"requires": […]}` in its inventory entry), or one
that starts on Bun without requiring `bun`; and a base Dockerfile that holds
Bun or a tool. To update a tool, bump the version in its `package.json`, run
`bun install --lockfile-only` there with the inventory's pinned Bun, and copy
the lockfile's packages into its entry. `scripts/check-updates.ts` does all
three for its update PRs, relocks every tool when the pinned Bun moves, and
lists in the PR the packages a relock added or removed and those that declare
install scripts.

Every build of the base or a layer (`scripts/build-vm-guest.sh`) then checks
the assembled guest:

- the base alone holds no tool and no Bun;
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

The vm-linux CI job runs the same script inside a task VM whose tools come
from the attached layers, and `src/isolation/guest-layers.e2e.test.ts` checks
the assembly itself there (each layer a read-only disk under a tmpfs
overlay, its links, a write that never reaches it, a layer that can't be
mounted failing the start). guest.yml's boot job runs both on the published
version, installed by name, before any pointer moves; and its `boot-arm64`
job does the same for the Apple silicon image (its own kernel, base and
layers, which share no file with x64's) under vz on `host-macos-arm64`, so
an arm64 layer kept from an earlier version is booted on the base it now
ships with. That is CI's check: no sign-in goes into CI. A real, signed-in task through each CLI runs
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
scripts/build-vm-guest.sh <dir>                       # mirab-guest-agent, rootfs.ext4, layers/*.sqfs, bzImage
```

```json
{ "vm": { "vz": "<bin>/mirab-vz", "kernel": "<dir>/bzImage", "rootfs": "<dir>/rootfs.ext4",
          "layers": [ { "name": "bun", "path": "<dir>/layers/bun.sqfs" },
                      { "name": "claude", "path": "<dir>/layers/claude.sqfs" },
                      { "name": "codex", "path": "<dir>/layers/codex.sqfs" } ] } }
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
needs 4. Rebuild the guest image from a mirab checkout at this version:
`bun run vm:image` (docs/VM.md).
```

Bump the number with any new guest op, or when an image needs something of
the host that an older mirab doesn't do. Protocol 1 was ping, pty, put and
exec; protocol 2 added list and get (`mirab sync`); protocol 3 is protocol
2's wire with the image split into a base and tool layers that the host
attaches (APS 29 §1): a mirab that speaks 2 would boot the base with no
tools, so it never sees a layered image (it follows
`protocol-2/latest.json`, which stays on the last one-rootfs image). A
protocol-2 agent answers this mirab exactly as a protocol-3 one does.
Protocol 4 is protocol 3's wire and layout, with the manifest signed with
LMS and ML-DSA-87 instead of Ed25519 ("Signing mirab-guest"): a mirab that
speaks 3 can't verify it, so it keeps following `protocol-3/latest.json`.
This mirab installs only protocol-4 images; a one-rootfs or protocol-3
image installed before it was verified with the Ed25519 key, so it isn't
used, and the next `prepare` installs a protocol-4 one (the one-rootfs
image's files go with the version after, as before).

## Live VM tests

The tests that boot real VMs (`src/**/*.e2e.test.ts`) run the same way on
both backends: point `TEST_VM_CONFIG_DIR` at a config directory whose
`isolation.json` has a `vm` block (vz on a Mac, Firecracker on Linux).

```sh
TEST_VM_CONFIG_DIR=<dir> bun test src/dev.e2e.test.ts src/dev-sync.e2e.test.ts
```

CI runs them under Firecracker on Linux (`.github/workflows/ci.yml`, job
`vm-linux`), with the guest built from the checkout.
