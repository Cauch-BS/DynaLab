#!/usr/bin/env bash
# Build the browser Boltzmann generator into two flavours:
#   dist/          single-threaded (works on any page)
#   dist-threads/  multithreaded: exports initThreadPool(n); needs a cross-origin-isolated page
#                  (COOP same-origin + COEP require-corp) and must run inside a Worker.
# Needs: cargo with the wasm32-unknown-unknown target and rust-src, and wasm-bindgen-cli 0.2.129
# (must match Cargo.toml). On NixOS without wasm-bindgen on PATH it comes from nixpkgs via `nix shell`.
# The threaded flavour rebuilds std with atomics (-Z build-std). That flag is nightly-only, so on a
# stable toolchain RUSTC_BOOTSTRAP=1 unlocks it for this one build.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
TARGET_ROOT="${CARGO_TARGET_DIR:-$HERE/target}"
GETRANDOM_CFG='--cfg getrandom_backend="wasm_js"'

bindgen() { # <wasm> <out-dir>
  rm -rf "$2" && mkdir -p "$2"
  if command -v wasm-bindgen >/dev/null 2>&1; then
    wasm-bindgen --target web --no-typescript --out-dir "$2" "$1"
  else
    nix shell nixpkgs#wasm-bindgen-cli -c wasm-bindgen --target web --no-typescript --out-dir "$2" "$1"
  fi
}

# 1) single-threaded (rustflags from .cargo/config.toml)
CARGO_TARGET_DIR="$TARGET_ROOT" cargo build --release --lib --target wasm32-unknown-unknown
bindgen "$TARGET_ROOT/wasm32-unknown-unknown/release/upside_bg_wasm.wasm" dist

if [ "${BG_WASM_THREADS:-1}" != "0" ]; then
  # 2) multithreaded: shared memory (atomics), std rebuilt to match, 4 GiB address-space ceiling.
  # Newer rustc no longer implies these linker flags from +atomics; wasm-bindgen's threads
  # support needs shared, imported memory and the TLS exports.
  LINK="-C link-arg=--shared-memory -C link-arg=--import-memory -C link-arg=--max-memory=4294967296"
  LINK="$LINK -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size"
  LINK="$LINK -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base"
  RUSTC_BOOTSTRAP="${RUSTC_BOOTSTRAP:-1}" \
  CARGO_TARGET_DIR="$TARGET_ROOT/threads" \
  RUSTFLAGS="$GETRANDOM_CFG -C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 $LINK" \
    cargo build --release --lib --target wasm32-unknown-unknown --features threads \
      -Z build-std=panic_abort,std
  bindgen "$TARGET_ROOT/threads/wasm32-unknown-unknown/release/upside_bg_wasm.wasm" dist-threads
fi
ls -l dist dist-threads 2>/dev/null
