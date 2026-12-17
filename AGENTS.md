# Running Strongroom

No secrets or environment variables are needed. Everything runs on Stellar testnet, and Friendbot funds the test accounts.

## Start the demo

```bash
npm install
npm run dev
```

Open the printed URL and press **Create a test vault**.

## Check the contract

```bash
npm test             # Rust unit tests (needs Rust + wasm32v1-none target)
npm run demo         # full scripted flow on testnet, prints transaction hashes
```

## Build

```bash
npm run build:contract   # contract -> build/quantum_vault.wasm
npm run build:app        # web app -> dist/
```

The web app loads the contract code from `app/public/quantum_vault.wasm`. After changing the contract, copy the new build there (`npm run build` does both).
