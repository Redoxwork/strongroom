// Shared client for the Quantum-Safe Vault (used by the web app and scripts).
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  Address, Asset, BASE_FEE, Networks, Operation, TransactionBuilder,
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

export const server = new rpc.Server(NETWORK.rpcUrl);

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
  const res = await server.sendTransaction(tx);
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
  if (/Auth|txBadAuth|Transaction (failed|rejected)/i.test(String(e?.message))) return "NotAuthorized";
  return String(e?.message || e).slice(0, 120);
};
export { hash };
