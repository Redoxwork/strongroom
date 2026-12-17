// Testnet check of the passkey path without a browser: a software P-256 key
// produces WebAuthn-shaped assertions for the PasskeyWallet contract.
import fs from "node:fs";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import * as V from "../client/vault.js";
import { b64url, derToRawLowS } from "../client/passkey.js";

globalThis.btoa ??= (s) => Buffer.from(s, "binary").toString("base64");
globalThis.atob ??= (s) => Buffer.from(s, "base64").toString("binary");
const XLM = (n) => BigInt(n) * V.STROOPS;
const owner = Keypair.random(), shop = Keypair.random();
await Promise.all([V.fund(owner.publicKey()), V.fund(shop.publicKey())]);

const sk = p256.utils.randomSecretKey();
const pub = p256.getPublicKey(sk, false);
const fakePasskey = async (payload) => {
  const authData = new Uint8Array([...sha256(new TextEncoder().encode("redoxwork.github.io")), 0x05, 0, 0, 0, 1]);
  const cdj = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: b64url(payload), origin: "https://redoxwork.github.io", crossOrigin: false }));
  const msg = new Uint8Array([...authData, ...sha256(cdj)]);
  const der = p256.sign(msg, sk, { format: "der", lowS: false });
  const e = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: xdr.ScVal.scvBytes(Buffer.from(v)) });
  return xdr.ScVal.scvMap([e("authenticator_data", authData), e("client_data_json", cdj), e("signature", derToRawLowS(der))]);
};

const wHash = await V.ensureWasm(owner.publicKey(), owner, fs.readFileSync("build/passkey_wallet.wasm"));
const vHash = await V.ensureWasm(owner.publicKey(), owner, fs.readFileSync("build/quantum_vault.wasm"));
const wallet = await V.deployPasskeyWallet(owner.publicKey(), owner, wHash, pub);
console.log("passkey wallet", wallet.contractId);
const pq = V.newQuantumKey();
const { vaultId } = await V.deployVault(owner.publicKey(), owner, vHash, { dailyKey: wallet.contractId, pqPublicKey: pq.publicKey, limit: XLM(100) });
console.log("vault", vaultId);
await V.deposit(owner.publicKey(), owner, vaultId, XLM(300));
const r = await V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(40), fakePasskey);
console.log("passkey spend ok", r.hash);
try { await V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(70), fakePasskey); console.log("UNEXPECTED over-limit success"); }
catch (e) { console.log("over limit blocked:", V.errorName(e)); }
const other = p256.utils.randomSecretKey();
const wrong = async (payload) => { const s = sk.slice(); sk.set(other); try { return await fakePasskey(payload); } finally { sk.set(s); } };
try { await V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(1), wrong); console.log("UNEXPECTED wrong key success"); }
catch (e) { console.log("wrong passkey blocked:", V.errorName(e)); }
const evs = await V.vaultEvents(vaultId);
fs.writeFileSync("deployments/testnet-passkey.json", JSON.stringify({ network: "testnet", passkeyWallet: wallet.contractId, vaultId, passkeySpendTx: r.hash, events: evs.map((e) => ({ name: e.name, tx: e.txHash })) }, null, 2));
console.log("events:", evs.map((e) => `${e.name}${e.data?.amount ? " " + Number(e.data.amount) / 1e7 : ""}`).join(", "));
