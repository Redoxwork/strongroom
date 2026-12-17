#!/usr/bin/env bash
# Builds the vault contract. If you have stellar-cli v30+ installed, this is
# the same as `stellar contract build`. Otherwise it uses tools/sbuild, which
# runs the same spec post-processing the CLI does.
set -euo pipefail
cd "$(dirname "$0")"
OUT=contracts/vault/target/wasm32v1-none/release/quantum_vault.wasm
if command -v stellar >/dev/null 2>&1; then
  (cd contracts/vault && stellar contract build)
else
  (cd contracts/vault && \
    SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2=1 STELLAR_CLI_VERSION=30.1.0 \
    cargo rustc --crate-type=cdylib --target=wasm32v1-none --release)
  (cd tools/sbuild && cargo build --release -q)
  tools/sbuild/target/release/sbuild "$OUT"
fi
mkdir -p build && cp "$OUT" build/quantum_vault.wasm
echo "built build/quantum_vault.wasm ($(wc -c < build/quantum_vault.wasm) bytes)"
