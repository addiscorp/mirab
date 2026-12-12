# The base of mirab-guest, the microVM guest image, for any architecture (the
# docker host's): Ubuntu 24.04, ca-certificates, git, iproute2, unzip, node,
# the runtime user, /workspace, mirab's guest agent and init; plus python3
# (fixture agents), busybox (udhcpc for NAT networking) and the tools agent
# CLIs expect (bash, ripgrep, ssh, procps). One recipe for every platform, vz
# and Firecracker alike.
# It holds no agent CLI and no Bun (APS 29 §1): each is a layer of its own
# (guest-agent/layers.Dockerfile), attached to a VM as a read-only disk and
# mounted at /opt/tools/<name> by init (guest-agent/layers.sh).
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
# Node, for programs a task brings that ship on npm. Digests from the release's SHASUMS256.txt.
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
# _apt is apt's own user: downloads run as it, not root.
# /etc/claude-code: where Claude Code reads its managed settings. A layer's
# settings are only ever linked as /etc/<its name> (guest-agent/layers.sh), so
# the base gives the claude layer's /etc/claude that second name.
RUN printf 'root:x:0:0:root:/root:/bin/sh\nruntime:x:1000:1000:mirab runtime:/workspace:/bin/sh\n_apt:x:42:65534::/nonexistent:/usr/sbin/nologin\n' > /etc/passwd \
 && printf 'root:x:0:\nruntime:x:1000:\nnogroup:x:65534:\n' > /etc/group \
 && mkdir -p /workspace /state /artifacts /toolchain /opt/tools /usr/local/lib/mirab \
 && printf '[safe]\n\tdirectory = *\n' > /etc/gitconfig \
 && ln -s claude /etc/claude-code
COPY init-mirab.sh /init-mirab.sh
COPY layers.sh /usr/local/lib/mirab/layers.sh
COPY mirab-guest-agent /usr/local/bin/mirab-guest-agent
RUN chmod 755 /init-mirab.sh /usr/local/lib/mirab/layers.sh /usr/local/bin/mirab-guest-agent
