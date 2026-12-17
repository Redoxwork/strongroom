# Strongroom

A Stellar vault where small payments take **Face ID or a fingerprint**, and anything bigger needs a **post-quantum signature** that Stellar verifies on-chain.

- **Everyday key:** a passkey (Face ID, Touch ID, fingerprint, Windows Hello) held by a small wallet contract. It can spend up to a daily allowance. A plain browser key is available too.
- **Quantum key:** an **ML-DSA-44** key made in the browser. Anything above the allowance, and every recovery action, needs its signature, which the contract checks with the ML-DSA host functions added in **Protocol 30 (Bell, CAP-87)**.

**Live app:** https://redoxwork.github.io/strongroom/ (Stellar testnet)

Built for Stellar Hacks: Full Orbit (December 2026). All code was written during the hackathon.

## Who it's for

People and teams keeping savings or a treasury on Stellar that has to stay safe for years. A quantum computer able to break today's signatures could sign for any normal account. Strongroom keeps daily spending as easy as unlocking your phone, and puts everything else behind a NIST post-quantum signature.

It also helps today: if the phone or everyday key is compromised, the attacker can only take what's left of that day's allowance, and the quantum key can freeze or replace the everyday key.

## How it works

| Action | Authorized by | Limit |
| --- | --- | --- |
| `spend` | Everyday key (passkey wallet, or a Stellar key) | Daily allowance, resets 00:00 UTC |
| `pq_withdraw` | Quantum key (ML-DSA-44) | Any amount |
| `pq_set_limit` | Quantum key | 0 freezes the everyday key |
| `pq_set_daily_key` | Quantum key | Replaces a lost or stolen everyday key |
| `deposit` | Anyone | None |

**Quantum actions** are authorized only by the ML-DSA signature, so any account can submit them and pay the fee. The signed message is the XDR of `[ "QSV1", network_id, vault_address, action, args, nonce ]`, which ties a signature to one network, one vault, one action with its exact arguments, and one nonce. `pq_payload(...)` returns those bytes so clients can check their encoding; the demo script does.

**Passkeys:** the everyday key can be a `PasskeyWallet` contract, a minimal custom account. When the vault calls `daily_key.require_auth()`, Soroban runs the wallet's `__check_auth`, which checks the WebAuthn assertion from the browser: the client data must name the exact authorization payload as its challenge, the user-presence flag must be set, and the P-256 signature over `authenticatorData || sha256(clientDataJSON)` must verify with the `secp256r1` host function. The wallet only authorizes contract calls, never contract deployments.

**Activity** is read from the vault's own events on Stellar (`vault_opened`, `deposit`, `spend`, `quantum_withdraw`, `limit_changed`, `daily_key_changed`), so it shows up on any device.

### Stellar 2026 features used

- **Protocol 30 (Bell):** `ml_dsa_44_verify`, native ML-DSA verification (CAP-87).
- **soroban-sdk v30:** `#[contractevent]` events, constructors, `CustomAccountInterface`.
- **secp256r1** verification for passkeys, and the Stellar Asset Contract for XLM.

## Verify it on testnet

Contract code (SHA-256): vault `73e52710cc9a8b8533ca0b03869e89a3e650cc1a82e221f5102c0e2beb4cf961`, passkey wallet `517967663706875dad148a2b8f461a96dff056ed08a40926b09532f28f8b70d6`.

**Scripted vault demo** ([`deployments/testnet.json`](deployments/testnet.json)), vault [`CDYM6JGL…YB24J`](https://stellar.expert/explorer/testnet/contract/CDYM6JGLWVNDMBBDCMTINKNLAUYMWTGHX3ZL2WAQIRWRYDBH2DCYB24J):

| Step | Result |
| --- | --- |
| Upload wasm | [`d8af81ad…`](https://stellar.expert/explorer/testnet/tx/d8af81adc253090ac6e3c02dc269b17d1ae704933104691d60154e5564b59222) |
| Deploy vault (limit 100 XLM/day) | [`9d1aeccc…`](https://stellar.expert/explorer/testnet/tx/9d1aeccce1796ef84dd4c5ee4aab9d97d1f032659542e17e0bd134ec1c2d95f2) |
| Deposit 500 XLM | [`a13a0674…`](https://stellar.expert/explorer/testnet/tx/a13a06741ea9fb40faade7b9e93b956bc585fc63649b8f668c872b90c5a1e65d) |
| Daily key spends 60 XLM | [`3af1cd3a…`](https://stellar.expert/explorer/testnet/tx/3af1cd3a217c9bcb40ab3b53c62a864d3e257b593091bf1d9c096bd9bfac3ded) |
| Daily key tries 50 XLM more (over limit) | Rejected: `OverDailyLimit` |
| Quantum key withdraws 300 XLM | [`df87fa17…`](https://stellar.expert/explorer/testnet/tx/df87fa1772f445cbc54c7f0fbba016f3bfb0d33b974b2c70eeff7bd18028e2ed) |
| Replay of used quantum signature | Rejected: `BadNonce` |
| Withdraw signed by a different quantum key | Rejected: `QuantumSignatureInvalid` |
| Thief with daily key takes remaining 40 XLM | [`e16784cd…`](https://stellar.expert/explorer/testnet/tx/e16784cdd0132999d8fa55b5ee0e52987bd46f519520751b2f2420186094416e) |
| Thief tries to drain 100 XLM | Rejected: `OverDailyLimit` |
| Quantum key freezes daily key (limit 0) | [`41b77623…`](https://stellar.expert/explorer/testnet/tx/41b77623b2484d5b1d2be6e58d8f65788cf25db01343f50d0083f2e946360e09) |
| Quantum key rotates daily key | [`90b627ed…`](https://stellar.expert/explorer/testnet/tx/90b627ed232fbc9e9195235fd9e45d0dfa8a830d4c13dc096d8675c30cac3f9f) |
| Quantum key sets limit to 200 XLM | [`8c806677…`](https://stellar.expert/explorer/testnet/tx/8c8066772574e15a0c7006c34c6b438e5a3de9160448cb157c1aff33f0e6e145) |
| Old (stolen) daily key tries to spend 10 XLM | Rejected: `NotAuthorized` |
| New daily key spends 10 XLM | [`adcdd894…`](https://stellar.expert/explorer/testnet/tx/adcdd8943c2818b07eef8fc01d5fc3605f8ecc64fa1d6e69ee1beee2664e03d4) |

**Passkey demo** ([`deployments/testnet-passkey.json`](deployments/testnet-passkey.json)): passkey wallet [`CD4U5JXM…PIN5`](https://stellar.expert/explorer/testnet/contract/CD4U5JXMUC2WAYFWV6ZCISIU7RQ4YNWKIQGUKBCFQSJCASMBP7WWPIN5) controls vault [`CCXRKMHG…JOOX`](https://stellar.expert/explorer/testnet/contract/CCXRKMHGE6YDXDWUVTUJZJHMHHP5ZGETCEGPXFDYFO2W3HROLMVNJOOX). A spend approved by the passkey: [`b94c6468…`](https://stellar.expert/explorer/testnet/tx/b94c646861054c4d4e1a521db37525dd778277f3889de7f6233c80588c7b6a50). An over-limit spend and a spend signed by a different passkey were both rejected.

Every vault made in the web app is its own contract, and its Activity page links each transaction.

## How to run

Requirements: Node 20+. For the contracts, Rust with the `wasm32v1-none` target.

```bash
git clone https://github.com/Redoxwork/strongroom
cd strongroom
npm install
npm run dev
```

Open the URL Vite prints (use `localhost`, which passkeys need), press **Create a test vault** and pick Face ID / fingerprint or a browser key. Friendbot funds the test accounts, so no wallet, keys or environment variables are needed.

```bash
npm test                 # 15 vault + 7 passkey wallet tests (Rust)
npm run build:contract   # both contracts -> build/
npm run demo             # scripted vault flow on testnet
npm run demo:passkey     # passkey wallet flow on testnet (software P-256 key)
npm run build:app        # production build into dist/
```

`npm run build:contract` uses `stellar contract build` when stellar-cli v30+ is installed. Without it, `build.sh` builds with cargo and runs `tools/sbuild`, which applies the same interface (spec) clean-up the CLI does, using Stellar's `soroban-spec` crate. That step only touches the interface metadata, not how the contract runs.

## Tests

- **Vault (15):** allowance within, over and after reset; quantum withdrawals with no Stellar auth; replayed signatures; tampered amounts or recipients; wrong quantum keys; a signature reused for another action or on another vault; the full theft story (drain attempt, freeze, key replacement, limit restored); bad inputs; a pinned message layout; events.
- **Passkey wallet (7):** valid WebAuthn assertions; signatures for another payload; a different passkey; a challenge that doesn't match; user presence off; tampered client data; base64url against a reference.
- **Browser:** end-to-end runs on testnet with Chrome's virtual authenticator, plus checks for slow or offline RPC, overlapping actions and page switches mid-transaction.

## Project layout

```
contracts/vault/            Vault contract and tests
contracts/passkey-wallet/   Passkey custom account and tests
client/vault.js             Message encoding, signing, transactions, events
client/passkey.js           WebAuthn passkey creation and signing
app/                        Web app (Vite, plain JS)
scripts/                    Testnet demos
tools/sbuild/               Build helper used when stellar-cli isn't installed
deployments/                Testnet records
```

## Honest limits

- **Testnet only, not audited.** Don't use it for real funds.
- **Network signatures are still Ed25519.** The account that submits transactions and pays fees signs with a normal key, so it isn't quantum-safe yet. The vault's funds are: anything above the allowance needs the ML-DSA signature. Stellar plans post-quantum account signers in 2027.
- **The quantum key lives in the browser** (`localStorage`). Backups are encrypted with a password (PBKDF2-SHA256, 310,000 rounds, AES-256-GCM), but losing both the browser data and the backup locks anything above the allowance for good. A production version would keep it in a hardware key or secure enclave.
- **Passkeys** sync through the device's account (iCloud Keychain, Google Password Manager and similar). Restoring a passkey vault on a new device needs that sync.
- **Activity** comes from RPC events, which testnet keeps for about a week; older entries and blocked attempts (which never reach the chain) come from the browser and the backup.
- The app generates and funds its own fee-paying account with Friendbot, so judges can try everything without a wallet.
- Nothing is mocked: every action in the app is a real testnet transaction.

## License

MIT
