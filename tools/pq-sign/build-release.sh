#!/bin/sh
# The release build of pq-sign, the one both pq-sign.yml and Sami (on the
# signer, before keygen) run, so the two come out byte for byte the same
# and the sha256 pinned in release.json is one both of them made:
#   tools/pq-sign/build-release.sh      prints `<sha256>  <path>` last
# - the toolchain: exactly rust-toolchain.toml's, through `rustup run`, so
#   another cargo or rustc on PATH (Homebrew's) can't be the one used; it
#   refuses when rustup or that toolchain doesn't answer with that version;
# - the macOS target: MACOSX_DEPLOYMENT_TARGET=11.0 for Rust and the C code;
# - no machine paths in the bytes: the checkout and Cargo's home remapped
#   (rustc and the C compiler), and no debug map at link time (-Wl,-S: the
#   linker's UUID would hash the object files' paths, ~/.rustup's among them);
# - its own target dir, inside the checkout.
# It prints the Xcode SDK, clang and ld versions before the sha256: the
# linker and the C compiler come from Xcode, so two builds match only on the
# same Xcode, and those lines say why when they don't.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
cargo_home=${CARGO_HOME:-$HOME/.cargo}
cd "$here"

pinned=$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)
case "$pinned" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "build-release.sh: rust-toolchain.toml pins no exact version ($pinned)" >&2; exit 1 ;;
esac
command -v rustup >/dev/null 2>&1 || { echo "build-release.sh: needs rustup (to run Rust $pinned exactly)" >&2; exit 1; }
rustc_v=$(rustup run "$pinned" rustc --version)
cargo_v=$(rustup run "$pinned" cargo --version)
case "$rustc_v" in "rustc $pinned "*) ;; *) echo "build-release.sh: rustc is '$rustc_v', not $pinned" >&2; exit 1 ;; esac
case "$cargo_v" in "cargo $pinned "*) ;; *) echo "build-release.sh: cargo is '$cargo_v', not $pinned" >&2; exit 1 ;; esac

unset CARGO_TARGET_DIR
export MACOSX_DEPLOYMENT_TARGET=11.0
export RUSTFLAGS="--remap-path-prefix=$root=/src --remap-path-prefix=$cargo_home=/cargo -C link-arg=-Wl,-S"
export CFLAGS="-ffile-prefix-map=$root=/src -ffile-prefix-map=$cargo_home=/cargo"
rustup run "$pinned" cargo build --locked --release --target aarch64-apple-darwin

echo "rust:  $rustc_v; $cargo_v"
echo "sdk:   macOS $(xcrun --show-sdk-version) ($(xcode-select -p))"
echo "clang: $(xcrun clang --version | head -1)"
echo "ld:    $(xcrun ld -v 2>&1 | head -1)"
echo "target: aarch64-apple-darwin, MACOSX_DEPLOYMENT_TARGET=$MACOSX_DEPLOYMENT_TARGET"
shasum -a 256 "$here/target/aarch64-apple-darwin/release/pq-sign"
