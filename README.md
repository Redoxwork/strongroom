# Strongroom

A Stellar vault where small payments take **Face ID or a fingerprint**, and anything bigger needs a **post-quantum signature** that Stellar verifies on-chain.

- **Everyday key:** a passkey (Face ID, Touch ID, fingerprint, Windows Hello) held by a small wallet contract. It can spend up to a daily allowance. A plain browser key is available too.
- **Quantum key:** an **ML-DSA-44** key made in the browser. Anything above the allowance, and every recovery action, needs its signature, which the contract checks with the ML-DSA host functions added in **Protocol 30 (Bell, CAP-87)**.

**Live app:** https://redoxwork.github.io/strongroom/ (Stellar testnet)

**Demo video:** https://youtu.be/fKvz7OYN4zU

Built for Stellar Hacks: Full Orbit (December 2026). All code was written during the hackathon.

## Who it's for

People and teams keeping savings or a treasury on Stellar that has to stay safe for years. A quantum computer able to break today's signatures could sign for any normal account. Strongroom keeps daily spending as easy as unlocking your phone, and puts everything else behind a NIST post-quantum signature.

It also helps today: if the phone or everyday key is compromised, the attacker can only take what's left of that day's allowance, and the quantum key can freeze or replace the everyday key.

## How it works

| Action | Authorized by | Limit |
| --- | --- | --- |
| `spend` | Everyday key (passkey wallet, or a Stellar key) | Allowance that refills over 24 hours |
| `pq_withdraw` | Quantum key (ML-DSA-44) | Any amount |
| `pq_set_limit` | Quantum key | 0 freezes the everyday key |
| `pq_set_daily_key` | Quantum key | Replaces a lost or stolen everyday key |
| `deposit` | Anyone | None |

**Quantum actions** are authorized only by the ML-DSA signature, so any account can submit them and pay the fee. The signed message is the XDR of `[ "QSV1", network_id, vault_address, action, args, nonce ]`, which ties a signature to one network, one vault, one action with its exact arguments, and one nonce. `pq_payload(...)` returns those bytes so clients can check their encoding; the demo script does.

**Passkeys:** the everyday key can be a `PasskeyWallet` contract, a minimal custom account. When the vault calls `daily_key.require_auth()`, Soroban runs the wallet's `__check_auth`, which checks the WebAuthn assertion from the browser: it must be a `webauthn.get` assertion for this website (the RP ID hash is fixed at deploy), its challenge must be the exact authorization payload, the authenticator must report that it **verified** the user (Face ID, fingerprint or PIN, not just a tap), and the P-256 signature over `authenticatorData || sha256(clientDataJSON)` must verify with the `secp256r1` host function. It only approves `spend` calls.

**Allowance:** the everyday allowance is a bucket that refills continuously over 24 hours, so there's no midnight reset to exploit.

**Vault password:** the quantum key is encrypted on the device (PBKDF2-SHA256, 310,000 rounds, AES-256-GCM). Every quantum action asks for the password; the key locks again after 5 minutes or when the tab is hidden, and repeated wrong passwords trigger a growing wait.

**Activity** is read from the vault's own events on Stellar (`vault_opened`, `deposit`, `spend`, `quantum_withdraw`, `limit_changed`, `daily_key_changed`), so it shows up on any device.

### Stellar 2026 features used

- **Protocol 30 (Bell):** `ml_dsa_44_verify`, native ML-DSA verification (CAP-87).
- **soroban-sdk v30:** `#[contractevent]` events, constructors, `CustomAccountInterface`.
- **secp256r1** verification for passkeys, and the Stellar Asset Contract for XLM.

## Verify it on testnet

Contract code (SHA-256): vault `3d4058b9ca73e656082a475b568e55e30aaf0b6b9007c44ac99c6b6a1cf43ebb`, passkey wallet `5db914bdfada9eb196f98a5c3b27b956ae465c2ef69cdd9df7a6a06c5ada34b1`.

**Scripted vault demo** ([`deployments/testnet.json`](deployments/testnet.json)), vault [`CBGZDJYA…XGH6W`](https://stellar.expert/explorer/testnet/contract/CBGZDJYAXGKXRNFJT2A64MIJSV3GNPZK7QGMOAW5FME2A7OAGLFXGH6W):

| Step | Result |
| --- | --- |
| Upload wasm | [`179e4b5d…`](https://stellar.expert/explorer/testnet/tx/179e4b5d7559a145fcb0e6fa4e04547ce0c2326dc8d610cf74f9cfa166415ca4) |
| Deploy vault (limit 100 XLM/day) | [`2bae74f2…`](https://stellar.expert/explorer/testnet/tx/2bae74f25f9be71aa669f9633b997b0dc14f02f955519720c344aab523306ee1) |
| Deposit 500 XLM | [`9bd1528a…`](https://stellar.expert/explorer/testnet/tx/9bd1528a71a98695f0cc0c6a61795a071ce179142e37e89acbab168555de0084) |
| Daily key spends 60 XLM | [`e26b2154…`](https://stellar.expert/explorer/testnet/tx/e26b2154878e6b36231078a194a1cc7b9ceec144c0f0348e9e667f27c4fc486c) |
| Daily key tries 50 XLM more (over limit) | Rejected: `OverDailyLimit` |
| Quantum key withdraws 300 XLM | [`bfae2f36…`](https://stellar.expert/explorer/testnet/tx/bfae2f367bea3f12cc92e4484127a8abb012d67a92ccaec476f5bcb7251fc550) |
| Replay of used quantum signature | Rejected: `BadNonce` |
| Withdraw signed by a different quantum key | Rejected: `QuantumSignatureInvalid` |
| Thief with daily key takes remaining 40 XLM | [`01257073…`](https://stellar.expert/explorer/testnet/tx/01257073637046dd37638df697487ca1334cbaa3f8865a29db5eb610f63d7167) |
| Thief tries to drain 100 XLM | Rejected: `OverDailyLimit` |
| Quantum key freezes daily key (limit 0) | [`2f2cdbc3…`](https://stellar.expert/explorer/testnet/tx/2f2cdbc341f4c614f13c39a7558e19efdfa674662857d08dc687e02babf76f13) |
| Quantum key rotates daily key | [`3eef45fe…`](https://stellar.expert/explorer/testnet/tx/3eef45fed22b87799f5b27f4f2fc21d58631506a2eeab67bf47c434c493d7b02) |
| Quantum key sets limit to 200 XLM | [`838d3b6b…`](https://stellar.expert/explorer/testnet/tx/838d3b6b03c9beaf8f579d103c768949b6fd17de90a215370394c3fcada35229) |
| Old (stolen) daily key tries to spend 10 XLM | Rejected: `NotAuthorized` |
| New daily key spends 10 XLM | [`a9c92fbe…`](https://stellar.expert/explorer/testnet/tx/a9c92fbe96faf15f49e2781b0856f725794148f65db57a6629a56ce6c0f0cfbd) |

**Passkey demo** ([`deployments/testnet-passkey.json`](deployments/testnet-passkey.json)): passkey wallet [`CCY4HGM2…HCO6`](https://stellar.expert/explorer/testnet/contract/CCY4HGM2IDBTE7QWGMN35WO6E47FC26ZF7DQAYNC7TDH62V42ETCHCO6) controls vault [`CC6EHPZT…XL7Y`](https://stellar.expert/explorer/testnet/contract/CC6EHPZTDORWPJ6MUO3FMPE4GXQAT2MS4XOJUDRSB5X4EBJ6TMTKXL7Y). A spend approved by the passkey: [`0261b2f6…`](https://stellar.expert/explorer/testnet/tx/0261b2f696845f0d5f8a162d222435b9aabeac20a383bbc7bc5960597edb9972). Every attack in the security table below was also run against this wallet on testnet and rejected.

Every vault made in the web app is its own contract, and its Activity page links each transaction.

## Security: how we tried to break in

We attacked our own vault. Each attack below was tried, and is now blocked; the contract ones run as tests on every build, and the passkey ones were also run against a live wallet on testnet.

| Attack | Before | Now |
| --- | --- | --- |
| Thief with your unlocked phone does a quantum withdrawal | Worked: the quantum key sat unlocked in the browser | Blocked: the quantum key is encrypted with your vault password, locks after 5 minutes or when you leave the tab, and repeated wrong guesses lock it out |
| Spend the full allowance at 23:59 and again at 00:00 | Worked: 2× the limit in 90 seconds | Blocked: the allowance refills gradually over 24 hours (`attack_midnight_burst_is_capped`) |
| Approve with a tap, without Face ID / fingerprint / PIN | Worked | Blocked: the wallet requires the user-verified flag (`attack_no_user_verification_rejected`) |
| Use an approval made on a phishing or lookalike site | Relied on the browser only | Blocked in the contract too: the wallet checks the site's RP ID hash (`attack_assertion_for_other_site_rejected`) |
| Pass a registration signature off as an approval | Not checked | Blocked: must be `webauthn.get` (`attack_create_type_rejected`) |
| Make the passkey wallet approve a token transfer or other call | Worked | Blocked: it only approves `spend` (`attack_wallet_signs_other_calls_rejected`) |
| Restore a booby-trapped backup file that injects code | Possible | Blocked: every field is validated, and anything shown is escaped |
| Load the app inside another site to trick clicks | Possible | Blocked: the app refuses to run in a frame |
| Run a stray or injected script | No policy | Blocked: strict Content Security Policy, no inline scripts, only Stellar's servers |
| Replay, alter, or move a quantum signature to another vault or network | Blocked from day one | Still blocked: nonce, vault, network, action and arguments are all signed |
| Use a photo or recording of your face | Not possible | The vault never sees a face. Face ID runs inside your device's secure chip and only releases a signature, so a copy of your face has nothing to unlock remotely |

What's left, honestly: someone who has your unlocked phone **and** your vault password controls the vault, just as with any wallet and its PIN. The fee account is a hot account in the browser, so send big withdrawals to your own wallet.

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
npm test                 # 17 vault + 11 passkey wallet tests (Rust), attacks included
npm run build:contract   # both contracts -> build/
npm run demo             # scripted vault flow on testnet
npm run demo:passkey     # passkey wallet flow on testnet (software P-256 key)
npm run build:app        # production build into dist/
```

`npm run build:contract` uses `stellar contract build` when stellar-cli v30+ is installed. Without it, `build.sh` builds with cargo and runs `tools/sbuild`, which applies the same interface (spec) clean-up the CLI does, using Stellar's `soroban-spec` crate. That step only touches the interface metadata, not how the contract runs.

## Tests

- **Vault (17):** includes the midnight-burst attack and gradual refill; allowance within, over and after reset; quantum withdrawals with no Stellar auth; replayed signatures; tampered amounts or recipients; wrong quantum keys; a signature reused for another action or on another vault; the full theft story (drain attempt, freeze, key replacement, limit restored); bad inputs; a pinned message layout; events.
- **Passkey wallet (11):** includes tap-only, phishing-site, registration-type and other-call attacks; valid WebAuthn assertions; signatures for another payload; a different passkey; a challenge that doesn't match; user presence off; tampered client data; base64url against a reference.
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
- **The quantum key lives in the browser,** encrypted with your vault password. Losing both the browser data and the backup (or forgetting the password) locks anything above the allowance for good. A production version would keep it in a hardware key.
- **Passkeys** sync through the device's account (iCloud Keychain, Google Password Manager and similar). Restoring a passkey vault on a new device needs that sync.
- **Activity** comes from RPC events, which testnet keeps for about a week; older entries and blocked attempts (which never reach the chain) come from the browser and the backup.
- The app generates and funds its own fee-paying account with Friendbot, so judges can try everything without a wallet.
- Nothing is mocked: every action in the app is a real testnet transaction.

## License

MIT
