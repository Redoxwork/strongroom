# Strongroom

A Stellar vault whose big withdrawals need a **post-quantum signature**, verified on-chain.

Small payments use an everyday Stellar key, capped by a daily allowance. Anything above the allowance, and every recovery action, needs an **ML-DSA-44** signature from a quantum key made in the browser. Stellar checks that signature inside the contract using the ML-DSA host functions added in **Protocol 30 (Bell, CAP-87)**.

- **Live app:** https://redoxwork.github.io/strongroom/
- **Network:** Stellar testnet
- **Built for:** Stellar Hacks: Full Orbit (December 2026). All code was written during the hackathon.

## Who it's for

People and teams holding savings or a treasury on Stellar that have to stay safe for years. A quantum computer that can break Ed25519 would let an attacker sign for any normal account. Strongroom keeps everyday spending convenient and puts everything else behind a NIST post-quantum signature.

The same split also helps today, before any quantum computer exists: if the everyday key leaks, the thief can only take what's left of that day's allowance, and the quantum key can freeze or replace the stolen key.

## How it works

| Action | Who authorizes it | Limit |
| --- | --- | --- |
| `spend` | Everyday key (normal Stellar auth) | Daily allowance, resets at 00:00 UTC |
| `pq_withdraw` | Quantum key (ML-DSA-44) | Any amount |
| `pq_set_limit` | Quantum key | Set to 0 to freeze the everyday key |
| `pq_set_daily_key` | Quantum key | Replaces a lost or stolen everyday key |
| `deposit` | Anyone | — |

Quantum actions are authorized **only** by the ML-DSA signature, so any account can submit them and pay the fee. The signed message is the XDR of:

```
[ "QSV1", network_id, vault_address, action, args, nonce ]
```

This ties every signature to one network, one vault, one action with its exact arguments, and one nonce, so it can't be replayed, moved to another vault, or reused for a different action. The contract exposes `pq_payload(action, args, nonce)` so clients can check their encoding against the contract byte for byte; the demo script does this.

### Stellar 2026 features used

- **Protocol 30 (Bell):** `env.crypto().ml_dsa_44_verify(...)`, the native ML-DSA verification host function (CAP-87).
- **soroban-sdk v30:** `#[contractevent]` events and constructor deployment (`__constructor`).
- **Stellar Asset Contract** for native XLM.

## Verify it on testnet

Contract code (WASM SHA-256): `c62234a73e94d7d349acb04123833d0cdc1503a550dff0e59bae76b5d43f40c5`

Reference vault from the scripted demo: [`CDBW6PUMRQYBTRF2OLKDQD3XO6KNBAJ5WAZLMNJJ24YTCD5R3O6K3IST`](https://stellar.expert/explorer/testnet/contract/CDBW6PUMRQYBTRF2OLKDQD3XO6KNBAJ5WAZLMNJJ24YTCD5R3O6K3IST)

| Step | Result |
| --- | --- |
| Deploy vault, 100 XLM/day allowance | [`b53542bd…`](https://stellar.expert/explorer/testnet/tx/b53542bd8e7f2a020e5948ef41e0081248643d995bd480fb83e30c72dc451d4f) |
| Deposit 500 XLM | [`4b32d391…`](https://stellar.expert/explorer/testnet/tx/4b32d3911277ecd25a2fb669818fc7c697861ff4b51297c4f2772a0fd03f9727) |
| Everyday key spends 60 XLM | [`c6f13b2c…`](https://stellar.expert/explorer/testnet/tx/c6f13b2c8db93f5f44a557609d2e06f987a038b02dab9c8a0c6b1b3d17e7bdfe) |
| Everyday key tries 50 XLM more | Rejected: `OverDailyLimit` |
| **Quantum key withdraws 300 XLM** | [`013b7915…`](https://stellar.expert/explorer/testnet/tx/013b79158533079ae91ecc9aa39dd13bb980524fb6378730a604af1ff0bb83e4) |
| Replay of a used quantum signature | Rejected: `BadNonce` |
| Withdrawal signed by a different quantum key | Rejected: signature invalid |
| Thief with the everyday key takes the remaining 40 XLM | [`10bdc56c…`](https://stellar.expert/explorer/testnet/tx/10bdc56ca7b770c01f0ce90dda456f6c52a28da83263ef253f404ee12b621684) |
| Thief tries to drain 100 XLM | Rejected: `OverDailyLimit` |
| Quantum key freezes the everyday key | [`12116d6f…`](https://stellar.expert/explorer/testnet/tx/12116d6f411d261b175eeaae2ea669dc15aa8aa7e376037ce6db2f293b3dae62) |
| Quantum key replaces the everyday key | [`10d52e5a…`](https://stellar.expert/explorer/testnet/tx/10d52e5aa733f693d357674b49e577903d2d7f714470068a6460fbc5dce082c7) |
| Quantum key sets the allowance to 200 XLM | [`60cb2b66…`](https://stellar.expert/explorer/testnet/tx/60cb2b66d2852dfe5d6da81dbb04221f6cb454dac3cee74bd988c858c61ffc88) |
| Old (stolen) everyday key tries 10 XLM | Rejected: not authorized |
| New everyday key spends 10 XLM | [`dd45e522…`](https://stellar.expert/explorer/testnet/tx/dd45e522a9b7f87cb51efe87d3fac27608f4aac93982ebb6a6d964c21d7ab0d7) |

The full record is in [`deployments/testnet.json`](deployments/testnet.json). Every vault made in the web app is its own contract from the same code, so each user's transactions are listed on their Activity page.

## How to run

Requirements: Node 20+ and, for the contract, Rust with the `wasm32v1-none` target.

```bash
git clone https://github.com/Redoxwork/strongroom
cd strongroom
npm install
npm run dev
```

Open the URL Vite prints and press **Create a test vault**. Friendbot funds the test accounts, so no wallet, keys or environment variables are needed.

Other commands:

```bash
npm test                 # 14 contract tests (Rust)
npm run build:contract   # build the contract to build/quantum_vault.wasm
npm run demo             # run the full scripted flow above on testnet
npm run build:app        # production build of the web app into dist/
```

`npm run build:contract` uses `stellar contract build` when stellar-cli v30+ is installed. Without it, `build.sh` builds with cargo and runs `tools/sbuild`, a small tool that applies the same interface (spec) clean-up step the CLI performs, using Stellar's own `soroban-spec` crate. That step only affects the contract's interface metadata, not how it runs.

## Tests

`contracts/vault/src/test.rs` covers:

- spending within, over and after resetting the daily allowance
- quantum withdrawals of any amount, with no Stellar auth needed
- replayed signatures, tampered amounts or recipients, wrong quantum keys
- a signature made for one action used for another, or on another vault
- the full theft story: drain attempt, freeze, key replacement, limit restored
- bad inputs, and a pinned message layout so client signing can't silently break

## Project layout

```
contracts/vault/   Soroban contract (Rust) and tests
client/vault.js    Shared JS client: message encoding, signing, transactions
app/               Web app (Vite, plain JS)
scripts/demo.mjs   End-to-end testnet demo
tools/sbuild/      Build helper used when stellar-cli isn't installed
deployments/       Testnet deployment record
```

## Honest limits

- **Testnet only, not audited.** Don't use it for real funds.
- **Network signatures are still Ed25519.** Stellar transactions themselves are signed by a normal key, so the account that submits and pays fees isn't quantum-safe yet. The vault's funds are: moving anything above the allowance needs the ML-DSA signature. Stellar's own roadmap adds post-quantum account signers in 2027.
- **Keys live in the browser.** The web app keeps the quantum key's seed in `localStorage` for the demo. Losing it without the backup file locks anything above the allowance permanently. A production version would keep it in a hardware key or an encrypted store.
- **The everyday key is generated by the app** rather than connected from a wallet, so judges can try everything without installing anything.
- **Activity history is local** to the browser that made it (and the backup file). Balances, keys and limits always come from the contract.
- Nothing is mocked: every action in the app is a real testnet transaction.

## License

MIT
