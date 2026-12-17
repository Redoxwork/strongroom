// Shared client for the Quantum-Safe Vault (used by the web app and scripts).
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  authorizeEntry, Address, Asset, BASE_FEE, Networks, Operation, TransactionBuilder,
  nativeToScVal, scValToNative, rpc, xdr, hash,
} from "@stellar/stellar-sdk";

export const NETWORK = {
  passphrase: Networks.TESTNET,
  rpcUrl: "https://soroban-testnet.stellar.org",
  friendbot: "https://friendbot.stellar.org",
  explorer: "https://stellar.expert/explorer/testnet",
};
export const XLM_SAC = Asset.native().contractId(NETWORK.passphrase);
export const STROOPS = 10_000_000n;

const rawServer = new rpc.Server(NETWORK.rpcUrl);

// Testnet RPC sometimes sheds load ("queue full", 429/503) or drops a
// connection. Those calls are safe to repeat, so retry them with backoff.
const TRANSIENT = /queue full|retry later|too many requests|429|502|503|504|timeout|network|fetch failed|ECONNRESET|socket hang up/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retrying(fn, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      const res = await fn();
      // simulation can also report the overload in its error field
      if (res && typeof res.error === "string" && TRANSIENT.test(res.error) && i < tries - 1) { await sleep(600 * 2 ** i); continue; }
      return res;
    } catch (e) {
      if (i >= tries - 1 || !TRANSIENT.test(String(e?.message || e))) throw e;
      await sleep(600 * 2 ** i);
    }
  }
}
const RETRIED = ["getAccount", "getLatestLedger", "simulateTransaction", "prepareTransaction", "getTransaction", "getEvents", "getContractWasmByHash"];
export const server = new Proxy(rawServer, {
  get(target, prop) {
    const v = target[prop];
    if (typeof v !== "function") return v;
    if (RETRIED.includes(prop)) return (...args) => retrying(() => v.apply(target, args));
    return v.bind(target);
  },
});

// ---------- quantum key ----------
export function newQuantumKey(seed = crypto.getRandomValues(new Uint8Array(32))) {
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  return { seed, publicKey, secretKey };
}

const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });

/** Arguments for each quantum action, in the order the contract hashes them. */
export const pqArgs = {
  withdraw: (to, amount) => [addr(to), i128(amount)],
  set_daily_key: (key) => [addr(key)],
  set_limit: (limit) => [i128(limit)],
};

/** The exact bytes the vault expects the quantum key to sign. */
export function pqMessage(vaultId, action, args, nonce) {
  const networkId = hash(Buffer.from(NETWORK.passphrase));
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("QSV1"),
    xdr.ScVal.scvBytes(networkId),
    addr(vaultId),
    xdr.ScVal.scvSymbol(action),
    xdr.ScVal.scvVec(args),
    u64(nonce),
  ]).toXDR();
}

export function pqSign(secretKey, vaultId, action, args, nonce) {
  return ml_dsa44.sign(pqMessage(vaultId, action, args, nonce), secretKey);
}

// ---------- transactions ----------
/** Builds, simulates, signs with `signer` (a Keypair, or async fn(txXdr) for wallets) and submits. */
export async function invoke(source, signer, contract, fn, args) {
  const acct = await server.getAccount(source);
  let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(60)
    .build();
  tx = await server.prepareTransaction(tx); // throws with the contract error on failure
  return submit(tx, signer);
}

export async function submit(tx, signer) {
  if (typeof signer === "function") {
    const signed = await signer(tx.toXDR());
    tx = TransactionBuilder.fromXDR(signed, NETWORK.passphrase);
  } else {
    tx.sign(signer);
  }
  let res;
  for (let i = 0; ; i++) {
    res = await retrying(() => server.sendTransaction(tx));
    if (res.status !== "TRY_AGAIN_LATER" || i >= 4) break; // not accepted yet: same signed tx, safe to resend
    await sleep(800 * 2 ** i);
  }
  if (res.status === "TRY_AGAIN_LATER") throw new Error("Stellar testnet is busy. Try again in a moment.");
  if (res.status === "ERROR") throw new Error("Transaction rejected: " + res.errorResult?.result().switch().name);
  for (let i = 0; i < 40; i++) {
    const r = await server.getTransaction(res.hash);
    if (r.status === "SUCCESS") return { hash: res.hash, result: r };
    if (r.status === "FAILED") throw new Error("Transaction failed: " + res.hash);
    await new Promise((s) => setTimeout(s, 1500));
  }
  throw new Error("Timed out waiting for " + res.hash);
}

/** Read-only call via simulation. */
export async function read(source, contract, fn, args = []) {
  const acct = await server.getAccount(source);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

// ---------- setup helpers ----------
/** Funds a testnet account with Friendbot (10,000 test XLM). */
export async function fund(publicKey) {
  const r = await fetch(`${NETWORK.friendbot}/?addr=${encodeURIComponent(publicKey)}`, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) {
    const body = await r.text();
    if (/already funded|createAccountAlreadyExist/i.test(body)) return;
    throw new Error("Friendbot couldn't fund the test account. Try again in a minute.");
  }
}

/** Uploads the contract code unless the network already has it. Returns the wasm hash. */
export async function ensureWasm(source, signer, wasmBytes) {
  const wasmHash = hash(Buffer.from(wasmBytes));
  try {
    await server.getContractWasmByHash(wasmHash);
    return wasmHash;
  } catch {
    const acct = await server.getAccount(source);
    let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
      .addOperation(Operation.uploadContractWasm({ wasm: Buffer.from(wasmBytes) }))
      .setTimeout(60)
      .build();
    tx = await server.prepareTransaction(tx);
    await submit(tx, signer);
    return wasmHash;
  }
}

/** Short fingerprint of a quantum public key, for display. */
export const fingerprint = (publicKey) =>
  [...hash(Buffer.from(publicKey))].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("").match(/.{4}/g).join(" ");

// ---------- custom-account (passkey) auth ----------
/**
 * Invokes a contract where some auth entries belong to contract accounts
 * (a passkey wallet). `authSigner(payload32)` returns the signature ScVal for
 * each such entry. The fee payer `source` signs the envelope.
 */
export async function invokeWithContractAuth(source, signer, contract, fn, args, authSigner) {
  const build = async (auth) => {
    const acct = await server.getAccount(source);
    return new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract, function: fn, args, ...(auth ? { auth } : {}) }))
      .setTimeout(120)
      .build();
  };
  const sim = await server.simulateTransaction(await build());
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const latest = await server.getLatestLedger();
  const entries = [];
  for (const entry of sim.result.auth) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") { entries.push(entry); continue; }
    entries.push(await authorizeEntry(
      entry,
      async (_preimage, payload) => ({ signatureScVal: await authSigner(payload) }),
      latest.sequence + 120,
      NETWORK.passphrase,
    ));
  }
  const tx = await server.prepareTransaction(await build(entries)); // re-simulates with the signed auth
  return submit(tx, signer);
}

/** Generic contract deploy with constructor args. */
export async function deployContract(source, signer, wasmHash, constructorArgs) {
  const acct = await server.getAccount(source);
  let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.createCustomContract({
      address: new Address(source),
      wasmHash,
      salt: Buffer.from(crypto.getRandomValues(new Uint8Array(32))),
      constructorArgs,
    }))
    .setTimeout(60)
    .build();
  tx = await server.prepareTransaction(tx);
  const r = await submit(tx, signer);
  return { hash: r.hash, contractId: Address.fromScVal(r.result.returnValue).toString() };
}

/** `rpId` is the website the passkey belongs to; the wallet only accepts approvals made for it. */
export const deployPasskeyWallet = (source, signer, wasmHash, publicKey, rpId) =>
  deployContract(source, signer, wasmHash, [
    xdr.ScVal.scvBytes(Buffer.from(publicKey)),
    xdr.ScVal.scvBytes(hash(Buffer.from(rpId))),
  ]);

/** Everyday spend authorized by a passkey wallet; `source` only pays the fee. */
export const spendWithPasskey = (source, signer, vault, to, amount, authSigner) =>
  invokeWithContractAuth(source, signer, vault, "spend", [addr(to), i128(amount)], authSigner);

// ---------- on-chain activity ----------
/**
 * Reads the vault's events from RPC. RPC keeps about a week of history, so
 * older events fall out of reach; the caller merges with what it already has.
 */
export async function vaultEvents(vaultId, startLedger) {
  const latest = await server.getLatestLedger();
  let start = Math.max(startLedger || latest.sequence - 17280, latest.sequence - 17280 * 6);
  const out = [];
  let cursor;
  for (let page = 0; page < 30; page++) {
    let res;
    try {
      res = await server.getEvents(cursor
        ? { cursor, filters: [{ type: "contract", contractIds: [vaultId] }], limit: 200 }
        : { startLedger: start, filters: [{ type: "contract", contractIds: [vaultId] }], limit: 200 });
    } catch (e) {
      const m = String(e?.message || e).match(/ledger range: (\d+)/);
      if (!cursor && m) { start = Number(m[1]); continue; }
      throw e;
    }
    for (const ev of res.events) {
      const topics = ev.topic.map((t) => scValToNative(t));
      const data = scValToNative(ev.value);
      out.push({ name: String(topics[0]), topics: topics.slice(1), data, txHash: ev.txHash, ledger: ev.ledger, at: ev.ledgerClosedAt, id: ev.id });
    }
    // RPC scans in chunks and hands back a cursor; when it stops moving, we're at the tip.
    if (!res.cursor || res.cursor === cursor) break;
    cursor = res.cursor;
  }
  return out;
}

// ---------- vault actions ----------
export async function deployVault(source, signer, wasmHash, { dailyKey, pqPublicKey, limit }) {
  const acct = await server.getAccount(source);
  let tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: NETWORK.passphrase })
    .addOperation(Operation.createCustomContract({
      address: new Address(source),
      wasmHash,
      salt: Buffer.from(crypto.getRandomValues(new Uint8Array(32))),
      constructorArgs: [addr(dailyKey), xdr.ScVal.scvBytes(Buffer.from(pqPublicKey)), addr(XLM_SAC), i128(limit)],
    }))
    .setTimeout(60)
    .build();
  tx = await server.prepareTransaction(tx);
  const r = await submit(tx, signer);
  return { hash: r.hash, vaultId: Address.fromScVal(r.result.returnValue).toString() };
}

export const deposit = (source, signer, vault, amount) =>
  invoke(source, signer, vault, "deposit", [addr(source), i128(amount)]);

export const spend = (dailyKey, signer, vault, to, amount) =>
  invoke(dailyKey, signer, vault, "spend", [addr(to), i128(amount)]);

/** Any account can submit a quantum action; only the ML-DSA signature authorizes it. */
export async function pqAction(source, signer, vault, secretKey, action, params) {
  const info = await read(source, vault, "info");
  const nonce = info.nonce;
  const args = pqArgs[action](...params);
  const sig = pqSign(secretKey, vault, action, args, nonce);
  const fn = { withdraw: "pq_withdraw", set_daily_key: "pq_set_daily_key", set_limit: "pq_set_limit" }[action];
  return invoke(source, signer, vault, fn, [...args, u64(nonce), xdr.ScVal.scvBytes(Buffer.from(sig))]);
}

export const vaultInfo = (source, vault) => read(source, vault, "info");

export const errorName = (e) => {
  const m = String(e?.message || e).match(/Error\(Contract, #(\d+)\)/);
  const names = { 1: "BadAmount", 2: "OverDailyLimit", 3: "BadNonce", 4: "BadLimit" };
  if (m) return names[m[1]] || `Contract error #${m[1]}`;
  if (/Crypto|InvalidInput|verify/i.test(String(e?.message))) return "QuantumSignatureInvalid";
  if (e?.name === "NotAllowedError" || /not allowed|timed out or was not allowed/i.test(String(e?.message))) return "PasskeyCancelled";
  if (/Auth|txBadAuth|Transaction (failed|rejected)/i.test(String(e?.message))) return "NotAuthorized";
  return String(e?.message || e).slice(0, 120);
};
export { hash };
