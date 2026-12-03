#!/bin/sh
# The release build of pq-sign, the one both pq-sign.yml and Sami (on the
# signer, before keygen) run, so the two come out byte for byte the same
# and the sha256 pinned in release.json is one both of them made:
#   tools/pq-sign/build-release.sh      prints `<sha256>  <path>` last
# - the toolchain: rust-toolchain.toml here (rustup's cargo, from this dir);
# - no machine paths in the bytes: the checkout and Cargo's home remapped
#   (rustc and the C compiler), and no debug map at link time (-Wl,-S: the
#   linker's UUID would hash the object files' paths, ~/.rustup's among them);
# - its own target dir, inside the checkout.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
cargo_home=${CARGO_HOME:-$HOME/.cargo}
cd "$here"
rustc --version
unset CARGO_TARGET_DIR
export RUSTFLAGS="--remap-path-prefix=$root=/src --remap-path-prefix=$cargo_home=/cargo -C link-arg=-Wl,-S"
export CFLAGS="-ffile-prefix-map=$root=/src -ffile-prefix-map=$cargo_home=/cargo"
cargo build --locked --release --target aarch64-apple-darwin
shasum -a 256 "$here/target/aarch64-apple-darwin/release/pq-sign"
