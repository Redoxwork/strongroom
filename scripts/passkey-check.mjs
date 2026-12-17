// Testnet check of the passkey path without a browser: a software P-256 key
// produces WebAuthn-shaped assertions for the PasskeyWallet contract.
import fs from "node:fs";
import { p256 } from "@noble/curves/nist.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import * as V from "../client/vault.js";
import { b64url, derToRawLowS } from "../client/passkey.js";

globalThis.btoa ??= (s) => Buffer.from(s, "binary").toString("base64");
globalThis.atob ??= (s) => Buffer.from(s, "base64").toString("binary");
const XLM = (n) => BigInt(n) * V.STROOPS;
const owner = Keypair.random(), shop = Keypair.random();
await Promise.all([V.fund(owner.publicKey()), V.fund(shop.publicKey())]);

const sk = p256.utils.randomSecretKey();
const pub = p256.getPublicKey(sk, false);
const makeSigner = ({ flags = 0x05, rp = "redoxwork.github.io", type = "webauthn.get" } = {}) => async (payload) => {
  const authData = new Uint8Array([...sha256(new TextEncoder().encode(rp)), flags, 0, 0, 0, 1]);
  const cdj = new TextEncoder().encode(JSON.stringify({ type, challenge: b64url(payload), origin: `https://${rp}`, crossOrigin: false }));
  const msg = new Uint8Array([...authData, ...sha256(cdj)]);
  const der = p256.sign(msg, sk, { format: "der", lowS: false });
  const e = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: xdr.ScVal.scvBytes(Buffer.from(v)) });
  return xdr.ScVal.scvMap([e("authenticator_data", authData), e("client_data_json", cdj), e("signature", derToRawLowS(der))]);
};
const fakePasskey = makeSigner();

const wHash = await V.ensureWasm(owner.publicKey(), owner, fs.readFileSync("build/passkey_wallet.wasm"));
const vHash = await V.ensureWasm(owner.publicKey(), owner, fs.readFileSync("build/quantum_vault.wasm"));
const wallet = await V.deployPasskeyWallet(owner.publicKey(), owner, wHash, pub, "redoxwork.github.io");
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
// ---- attacks, each must be rejected by the network ----
const attempt = async (label, fn) => {
  try { await fn(); console.log("UNEXPECTED SUCCESS:", label); attacks.push({ label, blocked: false }); }
  catch (e) { console.log("blocked:", label, "->", V.errorName(e)); attacks.push({ label, blocked: true }); }
};
const attacks = [];
await attempt("tap without Face ID / PIN (user not verified)", () =>
  V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(1), makeSigner({ flags: 0x01 })));
await attempt("approval made on a phishing site", () =>
  V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(1), makeSigner({ rp: "redoxwork-github.io.evil.example" })));
await attempt("registration signature passed off as approval", () =>
  V.spendWithPasskey(owner.publicKey(), owner, vaultId, shop.publicKey(), XLM(1), makeSigner({ type: "webauthn.create" })));
await attempt("passkey wallet used for a token transfer", async () => {
  // give the wallet 5 XLM, then try to move it with a passkey approval
  await V.invoke(owner.publicKey(), owner, V.XLM_SAC, "transfer", [new Address(owner.publicKey()).toScVal(), new Address(wallet.contractId).toScVal(), nativeToScVal(XLM(5), { type: "i128" })]);
  return V.invokeWithContractAuth(owner.publicKey(), owner, V.XLM_SAC, "transfer",
    [new Address(wallet.contractId).toScVal(), new Address(shop.publicKey()).toScVal(), nativeToScVal(XLM(5), { type: "i128" })], fakePasskey);
});
const evs = await V.vaultEvents(vaultId);
fs.writeFileSync("deployments/testnet-passkey.json", JSON.stringify({ network: "testnet", passkeyWallet: wallet.contractId, vaultId, passkeySpendTx: r.hash, attacks, events: evs.map((e) => ({ name: e.name, tx: e.txHash })) }, null, 2));
console.log("events:", evs.map((e) => `${e.name}${e.data?.amount ? " " + Number(e.data.amount) / 1e7 : ""}`).join(", "));
