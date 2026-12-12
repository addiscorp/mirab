# mirab-guest's tool layers (APS 29 §1-3): Bun and each agent CLI, one stage
# each, built on the base image (guest-agent/rootfs.Dockerfile, ROOTFS_IMAGE).
# scripts/build-vm-guest.sh turns each stage's /opt/tools/<name> into
# <name>.sqfs, a read-only squashfs image a VM gets as its own disk
# (guest-agent/layers.sh mounts it at /opt/tools/<name>), and runs the
# `assembled` stage, where every layer sits where a VM mounts it and
# guest-agent/tools-check.sh makes a real tool call through each CLI.
#
# What a layer holds depends only on its own inputs: Bun's pinned release,
# or the tool's package.json and bun.lock (installed with that Bun). Nothing
# of the base is in it, so a tool's new version changes its layer alone.
# Every pinned version and sha256 comes from guest-agent/components.json via
# scripts/guest-components.ts.
ARG ROOTFS_IMAGE
# Bun (APS 29 §3: a layer, not part of the base). Pinned: the station's TLS
# checks rely on this Bun (1.4 sends no encrypted ClientHello). Digests from
# the release's SHASUMS256.txt.
FROM ${ROOTFS_IMAGE} AS bun
ARG BUN_VERSION
ARG BUN_SHA256_X64
ARG BUN_SHA256_ARM64
RUN : "${BUN_VERSION:?BUN_VERSION build arg required}" \
 && arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/aarch64/') \
 && case "$arch" in x64) sum=$BUN_SHA256_X64 ;; aarch64) sum=$BUN_SHA256_ARM64 ;; *) echo "no pinned bun for $arch" >&2; exit 1 ;; esac \
 && : "${sum:?BUN_SHA256 build arg required for $arch}" \
 && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${arch}.zip" \
 && echo "$sum  /tmp/bun.zip" | sha256sum -c - \
 && mkdir -p /opt/tools/bun/bin /opt/tools/bun/.mirab/bin \
 && unzip -p /tmp/bun.zip "*/bun" > /opt/tools/bun/bin/bun && chmod 755 /opt/tools/bun/bin/bun && rm /tmp/bun.zip \
 && ln -s ../../bin/bun /opt/tools/bun/.mirab/bin/bun \
 && printf 'bun\n' > /opt/tools/bun/.mirab/name \
 && /bin/sh /usr/local/lib/mirab/layers.sh link bun
# workerd: Cloudflare Workers runtime (opt-in layer, requires no other layer).
FROM ${ROOTFS_IMAGE} AS workerd
ARG WORKERD_VERSION
ARG WORKERD_SHA256_X64
ARG WORKERD_SHA256_ARM64
RUN : "${WORKERD_VERSION:?WORKERD_VERSION build arg required}" \
 && arch=$(uname -m | sed 's/x86_64/64/;s/aarch64/arm64/') \
 && case "$arch" in 64) sum=$WORKERD_SHA256_X64 ;; arm64) sum=$WORKERD_SHA256_ARM64 ;; *) echo "no pinned workerd for $arch" >&2; exit 1 ;; esac \
 && : "${sum:?WORKERD_SHA256 build arg required for $arch}" \
 && curl -fsSL -o /tmp/workerd.gz "https://github.com/cloudflare/workerd/releases/download/v${WORKERD_VERSION}/workerd-linux-${arch}.gz" \
 && echo "$sum  /tmp/workerd.gz" | sha256sum -c - \
 && mkdir -p /opt/tools/workerd/bin /opt/tools/workerd/.mirab/bin \
 && gzip -dc /tmp/workerd.gz > /opt/tools/workerd/bin/workerd && chmod 755 /opt/tools/workerd/bin/workerd && rm /tmp/workerd.gz \
 && ln -s ../../bin/workerd /opt/tools/workerd/.mirab/bin/workerd \
 && printf 'workerd\n' > /opt/tools/workerd/.mirab/name
# The agent CLIs, each installed the way its makers ship it: their own npm
# package, with its launcher, its per-platform package (optionalDependencies:
# only this machine's os/cpu/libc build is installed) and nothing copied out
# by hand. Bun installs guest-agent/tools/<name>/ into /opt/tools/<name> from
# its bun.lock (--frozen-lockfile: every package at the locked version and
# sha512 integrity, or the build stops). No install script runs: each
# package.json has "trustedDependencies": [] (absent, Bun would run the
# scripts of packages on its built-in list) and the install says
# --ignore-scripts as well. scripts/build-vm-guest.sh then checks the
# installed packages are exactly the lockfile's for this platform.
#
# Neither CLI updates itself: a version moves only through its lockfile.
# Claude Code reads managed settings from /etc/claude-code for every session;
# Codex reads /etc/codex/config.toml even with --ignore-user-config. Each
# layer carries its own setting in .mirab/etc, which is linked as
# /etc/<layer name> when it mounts, and nowhere else: /etc/codex is the codex
# layer's, and /etc/claude the claude layer's, which the base names
# /etc/claude-code as well (a link, in guest-agent/rootfs.Dockerfile).
#
# Codex (#107): Ava's subscription tasks run it on the person's own ChatGPT
# sign-in, which arrives with the task (secret_files) and goes with the VM. Its
# platform package carries codex, codex-code-mode-host (every tool call runs
# through it), rg and bwrap side by side. Its JS launcher runs on the Bun
# layer, not Node (APS 29 §3), and execs the native codex: codex needs bun.
FROM bun AS codex
COPY tools/codex/package.json tools/codex/bun.lock /opt/tools/codex/
RUN cd /opt/tools/codex \
 && BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile --production --ignore-scripts --no-progress \
 && rm -rf /tmp/bun-cache \
 && mkdir -p .mirab/bin .mirab/etc \
 && printf '#!/bin/sh\nexec /usr/local/bin/bun /opt/tools/codex/node_modules/@openai/codex/bin/codex.js "$@"\n' > .mirab/bin/codex \
 && chmod 755 .mirab/bin/codex \
 && printf 'check_for_update_on_startup = false\n' > .mirab/etc/config.toml \
 && printf 'codex\n' > .mirab/name
# Claude Code: agents run it on the person's own subscription, its token added
# by the station on the way out (never in the VM). Bun links its bin straight
# to the platform package's native binary; the package's postinstall (which
# would copy that binary over the bin/claude.exe stub) does not run. It needs
# no other layer.
FROM bun AS claude
COPY tools/claude/package.json tools/claude/bun.lock /opt/tools/claude/
RUN cd /opt/tools/claude \
 && BUN_INSTALL_CACHE_DIR=/tmp/bun-cache bun install --frozen-lockfile --production --ignore-scripts --no-progress \
 && rm -rf /tmp/bun-cache \
 && mkdir -p .mirab/bin .mirab/etc \
 && ln -s ../../node_modules/.bin/claude .mirab/bin/claude \
 && printf '{\n  "env": { "DISABLE_AUTOUPDATER": "1" }\n}\n' > .mirab/etc/managed-settings.json \
 && printf 'claude\n' > .mirab/name
# Every layer where a VM mounts it, linked by the script init runs.
FROM bun AS assembled
COPY --from=workerd /opt/tools/workerd /opt/tools/workerd
COPY --from=codex /opt/tools/codex /opt/tools/codex
COPY --from=claude /opt/tools/claude /opt/tools/claude
RUN /bin/sh /usr/local/lib/mirab/layers.sh link workerd claude codex
