// End-to-end demo on Stellar testnet:
// deploy -> deposit -> daily spend -> limit hit -> quantum withdraw -> replay blocked
// -> "stolen daily key" -> freeze + rotate with the quantum key.
// Usage: node scripts/demo.mjs build/quantum_vault.wasm
import fs from "node:fs";
import { Keypair, Operation, TransactionBuilder, BASE_FEE, xdr } from "@stellar/stellar-sdk";
import * as V from "../client/vault.js";

const wasm = fs.readFileSync(process.argv[2] || "build/quantum_vault.wasm");
const XLM = (n) => BigInt(Math.round(n * 1e7));
const log = [];
const step = (name, data) => { log.push({ step: name, ...data }); console.log("✓", name, data.hash || data.error || ""); };
const expectFail = async (name, fn) => {
  try { await fn(); throw new Error("UNEXPECTED SUCCESS: " + name); }
  catch (e) { if (String(e.message).startsWith("UNEXPECTED")) throw e; step(name, { blocked: true, error: V.errorName(e), raw: String(e.message).slice(0, 200) }); }
};
const fund = async (kp) => {
  const r = await fetch(`${V.NETWORK.friendbot}/?addr=${kp.publicKey()}`);
  if (!r.ok) throw new Error("friendbot failed");
};

const owner = Keypair.random();     // pays fees, deposits, receives quantum withdrawals
const daily = Keypair.random();     // the everyday key
const newDaily = Keypair.random();  // replacement after "theft"
const shop = Keypair.random();      // someone the daily key pays
await Promise.all([owner, daily, newDaily, shop].map(fund));

// upload wasm
const acct = await V.server.getAccount(owner.publicKey());
let up = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: V.NETWORK.passphrase })
  .addOperation(Operation.uploadContractWasm({ wasm })).setTimeout(60).build();
up = await V.server.prepareTransaction(up);
const upRes = await V.submit(up, owner);
step("upload wasm", { hash: upRes.hash });

// quantum key (in the app this is made in the browser)
const pq = V.newQuantumKey();
const { vaultId, hash: deployHash } = await V.deployVault(owner.publicKey(), owner, V.hash(wasm), {
  dailyKey: daily.publicKey(), pqPublicKey: pq.publicKey, limit: XLM(100),
});
step("deploy vault (limit 100 XLM/day)", { hash: deployHash, vaultId });

// independent message encoding must match the contract byte-for-byte
const args = V.pqArgs.withdraw(owner.publicKey(), XLM(300));
const onchain = await V.read(owner.publicKey(), vaultId, "pq_payload",
  [xdr.ScVal.scvSymbol("withdraw"), xdr.ScVal.scvVec(args), xdr.ScVal.scvU64(0n)]);
const local = V.pqMessage(vaultId, "withdraw", args, 0);
if (Buffer.compare(Buffer.from(onchain), local) !== 0) throw new Error("payload mismatch");
step("client message encoding matches contract", { bytes: local.length });

step("deposit 500 XLM", { hash: (await V.deposit(owner.publicKey(), owner, vaultId, XLM(500))).hash });
step("daily key spends 60 XLM", { hash: (await V.spend(daily.publicKey(), daily, vaultId, shop.publicKey(), XLM(60))).hash });
await expectFail("daily key tries 50 XLM more (over limit)", () =>
  V.spend(daily.publicKey(), daily, vaultId, shop.publicKey(), XLM(50)));

const w = await V.pqAction(owner.publicKey(), owner, vaultId, pq.secretKey, "withdraw", [owner.publicKey(), XLM(300)]);
step("quantum key withdraws 300 XLM", { hash: w.hash });

// replay: resubmit the nonce-0 signature
const sig0 = V.pqSign(pq.secretKey, vaultId, "withdraw", args, 0);
await expectFail("replay of used quantum signature", () =>
  V.invoke(owner.publicKey(), owner, vaultId, "pq_withdraw",
    [...args, xdr.ScVal.scvU64(0n), xdr.ScVal.scvBytes(Buffer.from(sig0))]));

// wrong quantum key
const attacker = V.newQuantumKey();
await expectFail("withdraw signed by a different quantum key", () =>
  V.pqAction(owner.publicKey(), owner, vaultId, attacker.secretKey, "withdraw", [owner.publicKey(), XLM(10)]));

// theft story: thief has the daily key, spends the rest of today's allowance, then is capped
step("thief with daily key takes remaining 40 XLM", { hash: (await V.spend(daily.publicKey(), daily, vaultId, shop.publicKey(), XLM(40))).hash });
await expectFail("thief tries to drain 100 XLM", () =>
  V.spend(daily.publicKey(), daily, vaultId, shop.publicKey(), XLM(100)));

step("quantum key freezes daily key (limit 0)", { hash: (await V.pqAction(owner.publicKey(), owner, vaultId, pq.secretKey, "set_limit", [0])).hash });
step("quantum key rotates daily key", { hash: (await V.pqAction(owner.publicKey(), owner, vaultId, pq.secretKey, "set_daily_key", [newDaily.publicKey()])).hash });
step("quantum key sets limit to 200 XLM", { hash: (await V.pqAction(owner.publicKey(), owner, vaultId, pq.secretKey, "set_limit", [XLM(200)])).hash });
// 100 XLM of today's allowance is left, so only the key change can stop the old key
await expectFail("old (stolen) daily key tries to spend 10 XLM", () =>
  invokeAs(daily, "spend", [shop.publicKey(), XLM(10)]));
step("new daily key spends 10 XLM", { hash: (await V.spend(newDaily.publicKey(), newDaily, vaultId, shop.publicKey(), XLM(10))).hash });

async function invokeAs(kp, fn, [to, amount]) {
  // thief submits a spend from their own account, signing only with the old daily key
  return V.invoke(kp.publicKey(), kp, vaultId, fn, V.pqArgs.withdraw(to, amount));
}

const info = await V.vaultInfo(owner.publicKey(), vaultId);
const summary = {
  network: "testnet", vaultId, wasmHash: Buffer.from(V.hash(wasm)).toString("hex"),
  finalBalanceXLM: Number(info.balance) / 1e7, dailyKey: info.daily_key, nonce: Number(info.nonce),
  steps: log,
};
fs.mkdirSync("deployments", { recursive: true });
fs.writeFileSync("deployments/testnet.json", JSON.stringify(summary, (k, v) => typeof v === "bigint" ? v.toString() : v, 2));
console.log("\nVault:", vaultId, "| balance:", summary.finalBalanceXLM, "XLM | nonce:", summary.nonce);
