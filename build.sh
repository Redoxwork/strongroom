#!/usr/bin/env bash
# Builds both contracts. With stellar-cli v30+ installed this is the same as
# `stellar contract build`. Otherwise it uses tools/sbuild, which runs the same
# spec post-processing the CLI does.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
(cd tools/sbuild && cargo build --release -q)
for c in vault:quantum_vault passkey-wallet:passkey_wallet; do
  dir=${c%%:*}; name=${c##*:}
  out=contracts/$dir/target/wasm32v1-none/release/$name.wasm
  if command -v stellar >/dev/null 2>&1; then
    (cd contracts/$dir && stellar contract build)
  else
    (cd contracts/$dir && SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2=1 STELLAR_CLI_VERSION=30.1.0 \
      cargo rustc -q --crate-type=cdylib --target=wasm32v1-none --release)
    tools/sbuild/target/release/sbuild "$out"
  fi
  cp "$out" build/$name.wasm
  echo "built build/$name.wasm ($(wc -c < build/$name.wasm) bytes)"
done
