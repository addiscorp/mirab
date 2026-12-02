# Guest root filesystem for the microVM backends, any architecture (the
# docker host's). Same package set and layout as the Firecracker image
# (blue.git build-ubuntu.sh): Ubuntu 24.04, ca-certificates, git, iproute2,
# unzip, bun, node, claude, the runtime user, /workspace; plus python3 (fixture
# agents), busybox (udhcpc for NAT networking) and the tools agent CLIs expect
# (bash, ripgrep, ssh, procps). One recipe for every platform, vz and
# Firecracker alike.
# scripts/build-vm-guest.sh turns it into an ext4 image without root on the host.
# Every pinned version, package list and sha256 comes from
# guest-agent/components.json via scripts/guest-components.ts (APS 29).
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG BASE_PACKAGES
RUN : "${BASE_PACKAGES:?BASE_PACKAGES build arg required (see guest-agent/components.json)}" \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    $BASE_PACKAGES \
 && apt-get clean && rm -rf /var/lib/apt/lists/*
# Pinned: the station's TLS checks rely on this Bun (1.4 sends no
# encrypted ClientHello). Digests from the release's SHASUMS256.txt.
ARG BUN_VERSION
ARG BUN_SHA256_X64
ARG BUN_SHA256_ARM64
RUN : "${BUN_VERSION:?BUN_VERSION build arg required}" \
 && arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/aarch64/') \
 && case "$arch" in x64) sum=$BUN_SHA256_X64 ;; aarch64) sum=$BUN_SHA256_ARM64 ;; *) echo "no pinned bun for $arch" >&2; exit 1 ;; esac \
 && : "${sum:?BUN_SHA256 build arg required for $arch}" \
 && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${arch}.zip" \
 && echo "$sum  /tmp/bun.zip" | sha256sum -c - \
 && unzip -p /tmp/bun.zip "*/bun" > /usr/local/bin/bun && chmod 755 /usr/local/bin/bun && rm /tmp/bun.zip
# Node, for agent CLIs that ship on npm. Digests from the release's SHASUMS256.txt.
ARG NODE_VERSION
ARG NODE_SHA256_X64
ARG NODE_SHA256_ARM64
RUN : "${NODE_VERSION:?NODE_VERSION build arg required}" \
 && arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/') \
 && case "$arch" in x64) sum=$NODE_SHA256_X64 ;; arm64) sum=$NODE_SHA256_ARM64 ;; *) echo "no pinned node for $arch" >&2; exit 1 ;; esac \
 && : "${sum:?NODE_SHA256 build arg required for $arch}" \
 && curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.xz" \
 && echo "$sum  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' \
 && rm /tmp/node.tar.xz
# Claude Code, pinned like Bun: agents run it on the person's own subscription,
# its token added by the station on the way out (never in the VM). Digests from
# the release's manifest.json.
ARG CLAUDE_CODE_VERSION
ARG CLAUDE_SHA256_X64
ARG CLAUDE_SHA256_ARM64
RUN : "${CLAUDE_CODE_VERSION:?CLAUDE_CODE_VERSION build arg required}" \
 && arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/') \
 && case "$arch" in x64) sum=$CLAUDE_SHA256_X64 ;; arm64) sum=$CLAUDE_SHA256_ARM64 ;; *) echo "no pinned claude for $arch" >&2; exit 1 ;; esac \
 && : "${sum:?CLAUDE_SHA256 build arg required for $arch}" \
 && curl -fsSL -o /usr/local/bin/claude "https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/linux-${arch}/claude" \
 && echo "$sum  /usr/local/bin/claude" | sha256sum -c - \
 && chmod 755 /usr/local/bin/claude
# Codex, pinned the same way (#107): Ava's subscription tasks run it on the
# person's own ChatGPT sign-in, which arrives with the task (secret_files) and
# goes with the VM. The static musl build, digests from the GitHub release.
ARG CODEX_VERSION=0.160.1
ARG CODEX_SHA256_X64=9226581be592d18f7e7f740a352fdb63aa61e45e39f7eb9b09d3888c84bba33f
ARG CODEX_SHA256_ARM64=f54dc5852042445bf41da3aa31156f3cb02f52c5a1a04074de73dc5598f7e1f7
RUN triple=$(uname -m | sed 's/arm64/aarch64/')-unknown-linux-musl \
 && case "$triple" in x86_64-*) sum=$CODEX_SHA256_X64 ;; aarch64-*) sum=$CODEX_SHA256_ARM64 ;; *) echo "no pinned codex for $triple" >&2; exit 1 ;; esac \
 && curl -fsSL -o /tmp/codex.tar.gz "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-${triple}.tar.gz" \
 && echo "$sum  /tmp/codex.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/codex.tar.gz -C /tmp \
 && install -m 755 "/tmp/codex-${triple}" /usr/local/bin/codex \
 && rm -f /tmp/codex.tar.gz "/tmp/codex-${triple}"
# _apt is apt's own user: downloads run as it, not root.
RUN printf 'root:x:0:0:root:/root:/bin/sh\nruntime:x:1000:1000:mirab runtime:/workspace:/bin/sh\n_apt:x:42:65534::/nonexistent:/usr/sbin/nologin\n' > /etc/passwd \
 && printf 'root:x:0:\nruntime:x:1000:\nnogroup:x:65534:\n' > /etc/group \
 && mkdir -p /workspace /artifacts /toolchain \
 && printf '[safe]\n\tdirectory = *\n' > /etc/gitconfig
COPY init-mirab.sh /init-mirab.sh
COPY mirab-guest-agent /usr/local/bin/mirab-guest-agent
RUN chmod 755 /init-mirab.sh /usr/local/bin/mirab-guest-agent
