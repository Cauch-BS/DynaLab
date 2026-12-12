#!/usr/bin/env bash
# Build the browser Boltzmann generator: bg/upside-bg-wasm/dist/{upside_bg_wasm.js, upside_bg_wasm_bg.wasm}.
# Needs: rustup/cargo with the wasm32-unknown-unknown target, and wasm-bindgen-cli 0.2.129 (must match Cargo.toml).
# On NixOS without wasm-bindgen on PATH, it is taken from nixpkgs via `nix shell`.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HERE/target}"
cargo build --release --lib --target wasm32-unknown-unknown
WASM="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/upside_bg_wasm.wasm"
rm -rf dist && mkdir -p dist
if command -v wasm-bindgen >/dev/null 2>&1; then
  wasm-bindgen --target web --no-typescript --out-dir dist "$WASM"
else
  nix shell nixpkgs#wasm-bindgen-cli -c wasm-bindgen --target web --no-typescript --out-dir dist "$WASM"
fi
ls -l dist
