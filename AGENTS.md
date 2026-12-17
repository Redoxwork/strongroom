# Running Strongroom

No secrets or environment variables are needed. Everything runs on Stellar testnet, and Friendbot funds the test accounts.

## Start the demo

```bash
npm install
npm run dev
```

Open the printed URL on `localhost` (passkeys need a hostname, not an IP) and press **Create a test vault**.

## Check the contract

```bash
npm test             # Rust unit tests for both contracts (needs Rust + wasm32v1-none target)
npm run demo         # full scripted vault flow on testnet, prints transaction hashes
npm run demo:passkey # passkey wallet flow on testnet
```

## Build

```bash
npm run build:contract   # both contracts -> build/
npm run build:app        # web app -> dist/
```

The web app loads contract code from `app/public/quantum_vault.wasm` and `app/public/passkey_wallet.wasm`. After changing the contract, copy the new build there (`npm run build` does both).
