import "./polyfill.js";
// Never run inside another site's frame (clickjacking).
if (window.top !== window.self) { document.documentElement.innerHTML = "<p>Strongroom can't run inside another site.</p>"; throw new Error("framed"); }
import "./styles.css";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import * as V from "../../client/vault.js";
import { latticeSvg, latticeController } from "./lattice.js";
import { I, mark } from "./icons.js";
import { createPasskey, passkeySign, passkeysSupported } from "../../client/passkey.js";
import { encryptBackup, decryptBackup, askPassword, encryptSeed, decryptSeed } from "./backup.js";

const KEY = "strongroom.v1";
const DEFAULT_LIMIT = 100n * V.STROOPS;
const FIRST_DEPOSIT = 1000n * V.STROOPS;
const REPO = "https://github.com/Redoxwork/strongroom";
const PAGES = [
  { id: "overview", label: "Overview", icon: I.home },
  { id: "security", label: "Security", icon: I.shield },
  { id: "activity", label: "Activity", icon: I.list },
  { id: "keys", label: "Keys", icon: I.key },
];

// ---------- state ----------
let store = load();
let info = null;
let mode = "spend"; // overview form: spend | quantum | deposit
const app = document.getElementById("app");

// All transactions go through one queue: they share accounts (sequence numbers)
// and the vault's quantum nonce, so running two at once makes one of them fail.
let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

// Change page through the hash only, so each change renders exactly once.
function navigate(hash) {
  const target = hash.replace(/^#/, "");
  if (location.hash.replace(/^#/, "") === target) route();
  else location.hash = target;
}

function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save() { localStorage.setItem(KEY, JSON.stringify(store)); }
const hasVault = () => !!(store.vaultId && store.owner && (store.pqEnc || store.pqSeed) && (store.daily || store.passkey));
const isPasskey = () => store.dailyType === "passkey" && !!store.passkey;
const owner = () => Keypair.fromSecret(store.owner);
const daily = () => Keypair.fromSecret(store.daily);
// ---------- vault password: the quantum key is encrypted at rest ----------
let pqCache = null, pqTimer = null, pwFailures = 0, lockedUntil = 0;
const LOCK_AFTER = 5 * 60 * 1000;
function lockPq() { pqCache = null; clearTimeout(pqTimer); document.querySelectorAll("[data-lockstate]").forEach((e) => (e.textContent = "Locked")); }
function armLock() { clearTimeout(pqTimer); pqTimer = setTimeout(lockPq, LOCK_AFTER); document.querySelectorAll("[data-lockstate]").forEach((e) => (e.textContent = "Unlocked for 5 minutes")); }
document.addEventListener("visibilitychange", () => { if (document.hidden) lockPq(); }); // leaving the tab locks it
const pqPublicKey = () => store.pqPub ? hexToBytes(store.pqPub) : V.newQuantumKey(hexToBytes(store.pqSeed)).publicKey;
const lockError = (msg) => Object.assign(new Error(msg), { name: "VaultLocked" });

/** Returns the quantum key, asking for the vault password if it's locked. */
async function unlockPq(reason = "Enter your vault password to sign with the quantum key.") {
  if (pqCache) { armLock(); return pqCache; }
  if (store.pqSeed && !store.pqEnc) { // older vault: lock it now
    const pw = await askPassword({ title: "Set a vault password", text: "Your quantum key will be encrypted with it, and every quantum action will ask for it.", confirm: true, submitLabel: "Lock quantum key" });
    if (pw === null) throw lockError("Cancelled. The quantum key stayed locked.");
    const key = V.newQuantumKey(hexToBytes(store.pqSeed));
    store.pqEnc = await encryptSeed(store.pqSeed, pw); store.pqPub = bytesToHex(key.publicKey); delete store.pqSeed; save();
    pqCache = key; armLock(); return key;
  }
  if (Date.now() < lockedUntil) throw lockError(`Too many wrong passwords. Try again in ${Math.ceil((lockedUntil - Date.now()) / 1000)} seconds.`);
  const pw = await askPassword({ title: "Vault password", text: reason, submitLabel: "Unlock" });
  if (pw === null) throw lockError("Cancelled. The quantum key stayed locked.");
  let seed;
  try { seed = await decryptSeed(store.pqEnc, pw); }
  catch {
    pwFailures++;
    if (pwFailures >= 3) lockedUntil = Date.now() + 30000 * 2 ** (pwFailures - 3);
    throw lockError(pwFailures >= 3 ? "Wrong vault password. Locked for a while after repeated tries." : "Wrong vault password.");
  }
  pwFailures = 0;
  pqCache = V.newQuantumKey(hexToBytes(seed));
  armLock();
  return pqCache;
}
const dailyAddress = () => (isPasskey() ? store.passkey.wallet : daily().publicKey());
const loadWasm = async (name) => new Uint8Array(await (await fetch(new URL(name, document.baseURI))).arrayBuffer());

/** Everyday spend: a passkey prompt for passkey vaults, the browser key otherwise. */
function spendDaily(to, amount) {
  if (isPasskey()) {
    const o = owner();
    return V.spendWithPasskey(o.publicKey(), o, store.vaultId, to, amount, (payload) => passkeySign(store.passkey.credentialId, payload));
  }
  const d = daily();
  return V.spend(d.publicKey(), d, store.vaultId, to, amount);
}

/** Makes a new everyday key of the given type. Call apply() once the vault points at it. */
async function makeDailyKey(type) {
  const o = owner();
  if (type === "passkey") {
    const pk = await createPasskey("Strongroom everyday key");
    const h = await V.ensureWasm(o.publicKey(), o, await loadWasm("passkey_wallet.wasm"));
    const w = await V.deployPasskeyWallet(o.publicKey(), o, h, pk.publicKey, location.hostname);
    return {
      address: w.contractId, hash: w.hash,
      apply() { store.dailyType = "passkey"; store.passkey = { credentialId: pk.credentialId, publicKey: bytesToHex(pk.publicKey), wallet: w.contractId }; delete store.daily; },
    };
  }
  const kp = Keypair.random();
  await V.fund(kp.publicKey());
  return { address: kp.publicKey(), apply() { store.dailyType = "key"; store.daily = kp.secret(); delete store.passkey; } };
}

// ---------- helpers ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const bytesToHex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const hexToBytes = (h) => new Uint8Array(h.match(/.{2}/g).map((x) => parseInt(x, 16)));
const txLink = (h) => `${V.NETWORK.explorer}/tx/${h}`;
const contractLink = (id) => `${V.NETWORK.explorer}/contract/${id}`;
const ext = (href, label) => `<a href="${href}" target="_blank" rel="noopener">${label}</a>`;

function xlm(stroops, dp = 2) {
  const n = Number(BigInt(stroops)) / 1e7;
  return n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
function parseXlm(str) {
  const s = String(str).trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,7})?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  const v = BigInt(w) * V.STROOPS + BigInt((f + "0000000").slice(0, 7));
  return v > 0n ? v : null;
}
function toast(msg) {
  document.querySelectorAll(".toast").forEach((t) => t.remove());
  const t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status"); t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 2600);
}
function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.innerHTML; btn.textContent = label; btn.setAttribute("aria-busy", "true"); btn.disabled = true; }
  else if (btn.dataset.label) { btn.innerHTML = btn.dataset.label; btn.removeAttribute("aria-busy"); btn.disabled = false; }
}
function setResult(el, cls, html) { if (el) { el.className = `result ${cls}`; el.innerHTML = html; } }

const MESSAGES = {
  OverDailyLimit: "Blocked: that's more than the allowance available right now. Use a quantum withdrawal for bigger amounts.",
  BadNonce: "Blocked: that quantum signature was already used.",
  QuantumSignatureInvalid: "Blocked: the signature doesn't match this vault's quantum key.",
  NotAuthorized: "Blocked: this key isn't allowed to spend from the vault any more.",
  BadAmount: "Enter an amount above zero.",
  BadLimit: "The allowance can't be negative.",
  PasskeyCancelled: "Face ID or fingerprint was cancelled, so nothing was sent.",
};
const explain = (e) => {
  if (e?.name === "VaultLocked") return { name: "VaultLocked", text: e.message };
  const name = V.errorName(e);
  if (MESSAGES[name]) return { name, text: MESSAGES[name] };
  if (/underfunded|insufficient|balance/i.test(String(e?.message))) return { name, text: "The vault doesn't hold enough XLM for that." };
  return { name, text: `Something went wrong: ${name}` };
};
function addEntry(e) {
  store.entries = [{ t: Date.now(), ...e }, ...(store.entries || [])].slice(0, 100);
  save();
  drawRecent();
  drawActivity();
}

// ---------- landing ----------
function renderLanding() {
  document.title = "Strongroom — a quantum-safe vault on Stellar";
  app.innerHTML = `
  <header class="land-nav">
    <a class="brand" href="#">${mark}Strongroom</a>
    <div class="row">
      <label class="btn outline sm" for="restore-file" tabindex="0" id="restore-label">${I.upload}Restore</label>
      <input type="file" id="restore-file" accept="application/json,.json" hidden />
    </div>
  </header>
  <main>
    <section class="hero">
      <div class="hero-card">
        <div class="dots" aria-hidden="true"></div>
        <div class="hero-copy">
          <span class="kicker">${I.bolt.replace('aria-hidden="true"', 'aria-hidden="true" width="14" height="14"')}Live on Stellar testnet, Protocol 30</span>
          <h1>Savings that stay safe after quantum computers arrive.</h1>
          <p>Small payments take Face ID or a fingerprint. Anything bigger needs a post-quantum ML-DSA signature, and Stellar checks it on-chain before a single lumen moves.</p>
          <div class="row">
            <button class="btn on-cobalt" id="create">${I.plus}Create a test vault</button>
            <a class="btn ghost-cobalt" href="${REPO}" target="_blank" rel="noopener">View the code</a>
          </div>
          <p class="result" id="restore-result" style="color:#fff"></p>
        </div>
        <div class="preview" aria-hidden="true">
          <div class="balance">
            <div class="dots"></div>
            <div class="balance-label">Vault balance</div>
            <div class="balance-amt"><b>4,210.00</b><span>XLM</span></div>
            <div class="allow"><div class="allow-track"><i style="width:60%"></i></div><div class="allow-text"><span>60 of 100 XLM used today</span></div></div>
          </div>
          <div class="list">
            <div class="item"><span class="ico q">${I.lattice}</span><div class="item-main"><b>Quantum withdrawal</b><span>Signature verified on-chain</span></div><span class="item-amt">−300.00</span></div>
            <div class="item"><span class="ico b">${I.block}</span><div class="item-main"><b>Thief tried 680 XLM</b><span>Over the daily allowance</span></div><span class="item-amt b">Blocked</span></div>
            <div class="item"><span class="ico">${I.up}</span><div class="item-main"><b>Everyday spend</b><span>Within allowance</span></div><span class="item-amt">−20.00</span></div>
          </div>
        </div>
      </div>
    </section>

    <section class="features" aria-label="How Strongroom protects you">
      <div class="feature"><span class="ico">${I.fingerprint}</span><h2>Face ID for small payments</h2><p>Your everyday key is a passkey: Face ID or fingerprint, no seed phrase. It's capped by a daily allowance you choose.</p></div>
      <div class="feature"><span class="ico q">${I.lattice}</span><h2>Quantum key</h2><p>An ML-DSA-44 key made in your browser. Stellar verifies its signature inside the contract using Protocol 30.</p></div>
      <div class="feature"><span class="ico">${I.shield}</span><h2>Built-in recovery</h2><p>A stolen everyday key can only take what's left of today. The quantum key freezes or replaces it.</p></div>
    </section>

    <section class="how">
      <h2>How it works</h2>
      <ol class="steps">
        <li><b>Open a vault</b><span>You get your own vault contract, a quantum key and 1,000 test XLM in about half a minute.</span></li>
        <li><b>Spend day to day</b><span>Small payments just need Face ID or your fingerprint.</span></li>
        <li><b>Sign the big moves</b><span>Large withdrawals and key changes need the quantum key, and each signature works once.</span></li>
      </ol>
    </section>
  </main>
  <footer class="land-foot"><span>Testnet only. The contract is not audited, so don't use it for real money.</span><a href="${REPO}" target="_blank" rel="noopener">Source code</a></footer>`;
  $("#create").onclick = renderChooseKey;
  $("#restore-label").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#restore-file").click(); } };
  $("#restore-file").onchange = restoreFromFile;
}

async function restoreFromFile(ev) {
  const out = $("#restore-result") || $("#keys-result");
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  let b;
  try { b = JSON.parse(await file.text()); } catch { return setResult(out, "bad", "That file isn't a Strongroom backup."); }
  if (b.app !== "strongroom") return setResult(out, "bad", "That file isn't a Strongroom backup.");
  try {
    if (b.v === 2) {
      const pw = await askPassword({ title: "Unlock backup", text: `Enter the password for the backup of vault ${short(b.vaultId || "")}.`, submitLabel: "Unlock" });
      if (pw === null) return;
      b = { ...b, ...(await decryptBackup(b, pw)) };
    }
    store = sanitizeBackup(b);
    save();
    navigate("#overview");
    toast("Vault restored");
  } catch (e) {
    setResult(out, "bad", esc(e.message || "That file isn't a Strongroom backup."));
  }
}

/** Accepts only well-formed values from a backup file; anything else is dropped or rejected. */
function sanitizeBackup(b) {
  const bad = () => { throw new Error("That file isn't a Strongroom backup."); };
  const isHex = (v, n) => typeof v === "string" && new RegExp(`^[0-9a-f]{${n}}$`).test(v);
  const isB64 = (v) => typeof v === "string" && v.length < 4096 && /^[A-Za-z0-9+/=]+$/.test(v);
  const isB64url = (v) => typeof v === "string" && v.length < 512 && /^[A-Za-z0-9_-]+$/.test(v);
  if (!StrKey.isValidContract(String(b.vaultId)) || !StrKey.isValidEd25519SecretSeed(String(b.owner))) bad();
  const out = { vaultId: b.vaultId, owner: b.owner, entries: [] };
  if (b.dailyType === "passkey") {
    const p = b.passkey || {};
    if (!StrKey.isValidContract(String(p.wallet)) || !isB64url(p.credentialId) || !isHex(p.publicKey, 130)) bad();
    Object.assign(out, { dailyType: "passkey", passkey: { wallet: p.wallet, credentialId: p.credentialId, publicKey: p.publicKey } });
  } else {
    if (!StrKey.isValidEd25519SecretSeed(String(b.daily))) bad();
    Object.assign(out, { dailyType: "key", daily: b.daily });
  }
  if (b.pqEnc) {
    const e = b.pqEnc;
    if (!e.kdf || !e.cipher || !isB64(e.kdf.salt) || !isB64(e.cipher.iv) || !isB64(e.cipher.data) || !Number.isInteger(e.kdf.iterations) || e.kdf.iterations < 100000 || !isHex(b.pqPub, 2624)) bad();
    out.pqEnc = { kdf: { name: "PBKDF2-SHA256", iterations: e.kdf.iterations, salt: e.kdf.salt }, cipher: { name: "AES-256-GCM", iv: e.cipher.iv, data: e.cipher.data } };
    out.pqPub = b.pqPub;
  } else if (isHex(b.pqSeed, 64)) out.pqSeed = b.pqSeed;
  else bad();
  if (/^\d{1,30}$/.test(String(b.limit ?? ""))) out.limit = String(b.limit);
  if (Number.isInteger(b.createdLedger) && b.createdLedger > 0) out.createdLedger = b.createdLedger;
  if (StrKey.isValidEd25519PublicKey(String(b.thief ?? ""))) out.thief = b.thief;
  const kinds = new Set(["pq", "blocked", "deposit", "spend", "deploy"]);
  for (const e of Array.isArray(b.entries) ? b.entries.slice(0, 100) : []) {
    if (!e || !kinds.has(e.kind) || typeof e.text !== "string" || !Number.isFinite(e.t)) continue;
    const clean = { t: e.t, kind: e.kind, text: e.text.slice(0, 120) };
    if (isHex(e.hash, 64)) clean.hash = e.hash;
    if (/^\d{1,30}$/.test(String(e.amount ?? ""))) clean.amount = String(e.amount);
    if (e.dir === "in" || e.dir === "out") clean.dir = e.dir;
    out.entries.push(clean);
  }
  return out;
}

// ---------- create ----------
function renderChooseKey() {
  const pk = passkeysSupported();
  app.innerHTML = `
  <header class="land-nav"><a class="brand" href="#">${mark}Strongroom</a></header>
  <main class="create">
    <div class="card">
      <h1>Choose your everyday key</h1>
      <p class="sub" style="margin-top:6px">It pays small amounts up to your daily allowance. Big moves always need the quantum key.</p>
      <div class="choices">
        <button class="choice" data-type="passkey" ${pk ? "" : "disabled"}>
          <span class="ico q">${I.fingerprint}</span>
          <span><b>Face ID or fingerprint</b><span>A passkey on this device. No seed phrase, nothing to copy. ${pk ? "Recommended." : "This browser doesn't support passkeys."}</span></span>
        </button>
        <button class="choice" data-type="key">
          <span class="ico">${I.key}</span>
          <span><b>Browser key</b><span>A normal Stellar key kept in this browser. Works everywhere.</span></span>
        </button>
      </div>
      <p class="small sub" style="margin-top:14px">Either way, your quantum key is made in this browser and Stellar checks it on-chain.</p>
    </div>
  </main>`;
  document.querySelectorAll("[data-type]").forEach((b) => (b.onclick = () => renderCreating(b.dataset.type)));
}

async function renderCreating(type = "key") {
  const steps = type === "passkey"
    ? [["fund", "Create a funded test account"], ["daily", "Set up Face ID or fingerprint"], ["pq", "Generate your quantum key and lock it"], ["deploy", "Deploy your vault contract"], ["deposit", "Deposit 1,000 test XLM"]]
    : [["fund", "Create two funded test accounts"], ["pq", "Generate your quantum key and lock it"], ["deploy", "Deploy your vault contract"], ["deposit", "Deposit 1,000 test XLM"]];
  app.innerHTML = `
  <header class="land-nav"><a class="brand" href="#">${mark}Strongroom</a></header>
  <main class="create">
    <div class="card">
      <h1>Opening your vault</h1>
      <p class="sub" style="margin-top:6px">Everything runs on Stellar testnet. Keep this tab open.</p>
      <ol class="progress">${steps.map(([k, t]) => `<li data-step="${k}" data-state="todo"><span class="st"></span><div><div>${t}</div><div class="small sub" data-extra></div></div></li>`).join("")}</ol>
      <p class="result" id="create-result"></p>
    </div>
  </main>`;
  const set = (k, state, extra) => {
    const li = $(`[data-step="${k}"]`);
    li.dataset.state = state;
    li.querySelector(".st").textContent = state === "done" ? "✓" : state === "error" ? "!" : "";
    if (extra) li.querySelector("[data-extra]").innerHTML = extra;
  };
  const out = $("#create-result");
  let current = "fund";
  try {
    const o = Keypair.random();
    store = { owner: o.secret(), entries: [] }; // owner first, so makeDailyKey can use it
    set("fund", "active");
    await V.fund(o.publicKey());
    let dailyKey;
    if (type === "key") { dailyKey = await makeDailyKey("key"); set("fund", "done"); }
    else {
      set("fund", "done");
      current = "daily"; set("daily", "active", "Your device will ask you to confirm.");
      dailyKey = await makeDailyKey("passkey");
      set("daily", "done", `Passkey wallet ${ext(contractLink(dailyKey.address), `<span class="mono">${short(dailyKey.address)}</span>`)}`);
    }

    current = "pq"; set("pq", "active", "Choose a vault password. It locks your quantum key.");
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const key = V.newQuantumKey(seed);
    const vaultPw = await askPassword({ title: "Set a vault password", text: "It encrypts your quantum key on this device. Big withdrawals and key changes will ask for it. Nobody can reset it for you.", confirm: true, submitLabel: "Lock quantum key" });
    if (vaultPw === null) throw lockError("You need a vault password to protect the quantum key.");
    const pqEnc = await encryptSeed(bytesToHex(seed), vaultPw);
    pqCache = key; armLock();
    set("pq", "done", `ML-DSA-44, fingerprint <span class="mono">${V.fingerprint(key.publicKey)}</span>, locked with your password`);

    current = "deploy"; set("deploy", "active");
    const createdLedger = (await V.server.getLatestLedger()).sequence;
    const wasmHash = await V.ensureWasm(o.publicKey(), o, await loadWasm("quantum_vault.wasm"));
    const { vaultId, hash } = await V.deployVault(o.publicKey(), o, wasmHash, { dailyKey: dailyKey.address, pqPublicKey: key.publicKey, limit: DEFAULT_LIMIT });
    store = { vaultId, owner: o.secret(), pqEnc, pqPub: bytesToHex(key.publicKey), limit: DEFAULT_LIMIT.toString(), createdLedger, entries: [] };
    dailyKey.apply();
    addEntry({ kind: "deploy", text: "Vault opened, 100 XLM daily allowance", hash });
    set("deploy", "done", ext(contractLink(vaultId), `<span class="mono">${short(vaultId)}</span>`));

    current = "deposit"; set("deposit", "active");
    const dep = await V.deposit(o.publicKey(), o, vaultId, FIRST_DEPOSIT);
    addEntry({ kind: "deposit", text: "Deposit", amount: FIRST_DEPOSIT.toString(), dir: "in", hash: dep.hash });
    set("deposit", "done");
    setTimeout(() => { navigate("#overview"); toast("Vault ready"); }, 500);
  } catch (e) {
    set(current, "error");
    if (!store.vaultId) store = load();
    setResult(out, "bad", `${esc(explain(e).text)} <button class="btn outline sm" id="retry" style="margin-left:8px">Try again</button>`);
    $("#retry").onclick = () => renderCreating(type);
  }
}

// ---------- app shell ----------
function currentPage() {
  const id = location.hash.replace("#", "");
  return PAGES.some((p) => p.id === id) ? id : "overview";
}

function renderShell(page) {
  const nav = PAGES.map((p) => `<a href="#${p.id}" ${p.id === page ? 'aria-current="page"' : ""}>${p.icon}<span>${p.label}</span></a>`).join("");
  app.innerHTML = `
  <div class="shell">
    <aside class="side" aria-label="Main">
      <a class="brand" href="#overview">${mark}Strongroom</a>
      <nav class="nav">${nav}</nav>
      <div class="side-foot">
        <button class="btn outline sm block" data-backup>${I.download}Back up keys</button>
        <div class="netstat"><span class="dot" data-net-dot></span><span data-net-text>Connecting to testnet…</span></div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <a class="brand" href="#overview">${mark}Strongroom</a>
        <div class="netstat"><span class="dot" data-net-dot></span><span data-net-short>Testnet</span></div>
      </header>
      <main class="content" id="content"></main>
    </div>
    <nav class="tabbar" aria-label="Main">${nav}</nav>
  </div>`;
  document.querySelectorAll("[data-backup]").forEach((b) => (b.onclick = backup));
  const views = { overview: viewOverview, security: viewSecurity, activity: viewActivity, keys: viewKeys };
  views[page]();
  $("#content").focus?.();
}

function pageHead(title, subtitle) {
  return `<div class="page-head">
    <div><h1>${title}</h1>${subtitle ? `<p>${subtitle}</p>` : ""}</div>
    <div class="idchip" title="Vault contract address"><span>${short(store.vaultId)}</span><button data-copy-id>${"Copy"}</button></div>
  </div>`;
}
function bindHead() {
  const b = $("[data-copy-id]");
  if (b) b.onclick = async () => { try { await navigator.clipboard.writeText(store.vaultId); toast("Vault address copied"); } catch { toast(store.vaultId); } };
}

function balanceCard() {
  return `<section class="balance" aria-live="polite">
    <div class="dots" aria-hidden="true"></div>
    <div class="balance-label">Vault balance</div>
    <div class="balance-amt"><b data-bal>—</b><span>XLM</span></div>
    <div class="allow">
      <div class="allow-track" data-track><i></i></div>
      <div class="allow-text"><span data-allow>Checking the allowance…</span><span data-reset></span></div>
    </div>
    <div class="balance-actions">
      <button class="btn on-cobalt" data-jump="quantum">${I.lattice}Quantum withdraw</button>
      <button class="btn ghost-cobalt" data-jump="deposit">${I.down}Deposit</button>
    </div>
  </section>`;
}

function statsRow() {
  return `<div class="stats">
    <div class="stat"><span>Available now</span><b data-left>—</b></div>
    <div class="stat"><span>Everyday key</span><b data-keystate>—</b></div>
    <div class="stat"><span>Signatures</span><b data-nonce>—</b></div>
  </div>`;
}

// ---------- overview ----------
function viewOverview() {
  const ownerPk = owner().publicKey();
  mode = "spend"; // a fresh visit always starts on the everyday spend
  $("#content").innerHTML = `
    ${pageHead("Overview", "Your vault at a glance.")}
    <div class="grid">
      <div class="stack">
        ${balanceCard()}
        ${statsRow()}
        <section class="card" id="move">
          <div class="card-head"><div><h2>Move money</h2><p>Pick how you want to move XLM.</p></div></div>
          <div class="seg" role="tablist" aria-label="Type of transfer">
            <button role="tab" data-mode="spend">Spend</button>
            <button role="tab" data-mode="quantum" data-q>Quantum</button>
            <button role="tab" data-mode="deposit">Deposit</button>
          </div>
          <form id="move-form" novalidate>
            <div class="form-note" data-note></div>
            <div class="field" data-to-field><label for="to">Send to</label><input class="mono" id="to" value="${ownerPk}" autocomplete="off" spellcheck="false" /><span class="hint">Any funded testnet address. Your main account is filled in.</span></div>
            <div class="field"><label for="amt">Amount</label><div class="input-wrap"><input id="amt" inputmode="decimal" placeholder="0.00" autocomplete="off" /><span class="suffix">XLM</span></div></div>
            <div class="lattice-box" data-lattice-box hidden>
              ${latticeSvg({ cols: 34, rows: 4, gap: 11, r: 2, id: "lattice" })}
              <div class="lattice-cap"><b data-lat-text>Ready to sign</b><span>ML-DSA-44</span></div>
            </div>
            <button class="btn primary block" type="submit" data-submit>Spend</button>
            <p class="result" id="move-result"></p>
          </form>
        </section>
      </div>
      <div class="stack">
        <section class="card">
          <div class="card-head"><div><h2>Recent activity</h2><p>Live from Stellar. Every entry links to its transaction.</p></div><a href="#activity" class="small">See all</a></div>
          <div class="list" data-recent></div>
        </section>
        <section class="card">
          <div class="card-head"><div><h2>Lost your everyday key?</h2><p>Run the steal test to see what a thief could do, then lock them out.</p></div></div>
          <a class="btn outline block" href="#security">${I.shield}Open security</a>
        </section>
      </div>
    </div>`;
  bindHead();
  document.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));
  document.querySelectorAll("[data-jump]").forEach((b) => (b.onclick = () => { setMode(b.dataset.jump); $("#move").scrollIntoView({ behavior: "smooth", block: "start" }); $("#amt").focus({ preventScroll: true }); }));
  $("#move-form").onsubmit = onMove;
  setMode(mode);
  drawRecent();
  refresh();
}

function setMode(m) {
  mode = m;
  document.querySelectorAll("[data-mode]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === m)));
  const note = $("[data-note]"), submit = $("[data-submit]"), toField = $("[data-to-field]"), lat = $("[data-lattice-box]");
  if (!note) return;
  const left = info ? xlm(info.available, 0) : "…";
  const copy = {
    spend: [`${isPasskey() ? I.fingerprint : I.key}<span>${isPasskey() ? "Confirmed with Face ID or fingerprint" : "Signed by your everyday key"}. Up to <b data-left-inline>${left}</b> XLM more today.</span>`, "Spend", false],
    quantum: [`${I.lattice}<span>Any amount. Signed with your quantum key in this browser, then verified by Stellar on-chain.</span>`, "Sign and withdraw", true],
    deposit: [`${I.down}<span>Moves XLM from your main account into the vault.</span>`, "Deposit", false],
  }[m];
  note.innerHTML = copy[0];
  note.classList.toggle("q", m === "quantum");
  submit.textContent = copy[1];
  submit.dataset.label = copy[1];
  toField.hidden = m === "deposit";
  lat.hidden = !copy[2];
  latticeController($("#lattice")).reset();
  $("[data-lat-text]").textContent = "Ready to sign";
  setResult($("#move-result"), "", "");
}

async function onMove(ev) {
  ev.preventDefault();
  const out = $("#move-result"), btn = $("[data-submit]");
  const amount = parseXlm($("#amt").value);
  const to = $("#to").value.trim();
  if (mode !== "deposit" && !StrKey.isValidEd25519PublicKey(to)) return setResult(out, "bad", "Enter a Stellar address that starts with G.");
  if (!amount) return setResult(out, "bad", "Enter an amount, like 25 or 12.5.");
  const o = owner();
  try {
    if (mode === "spend") {
      busy(btn, true, isPasskey() ? "Confirm on device…" : "Sending…");
      setResult(out, "wait", isPasskey() ? "Confirm with Face ID or fingerprint…" : "Signing with your everyday key…");
      const r = await serial(() => spendDaily(to, amount));
      addEntry({ kind: "spend", text: `Everyday spend to ${short(to)}`, amount: amount.toString(), dir: "out", hash: r.hash });
      setResult(out, "ok", `Sent ${xlm(amount)} XLM. ${ext(txLink(r.hash), "View transaction")}`);
    } else if (mode === "deposit") {
      busy(btn, true, "Depositing…"); setResult(out, "wait", "Moving XLM into the vault…");
      const r = await serial(() => V.deposit(o.publicKey(), o, store.vaultId, amount));
      addEntry({ kind: "deposit", text: "Deposit from main account", amount: amount.toString(), dir: "in", hash: r.hash });
      setResult(out, "ok", `Deposited ${xlm(amount)} XLM. ${ext(txLink(r.hash), "View transaction")}`);
    } else {
      const r = await quantum("withdraw", [to, amount], { btn, out, lattice: $("#lattice") });
      addEntry({ kind: "pq", text: `Quantum withdrawal to ${short(to)}`, amount: amount.toString(), dir: "out", hash: r.hash });
      setResult(out, "ok", `Signature verified on-chain. ${xlm(amount)} XLM sent. ${ext(txLink(r.hash), "View transaction")}`);
    }
    const amt = $("#amt"); if (amt) amt.value = "";
  } catch (e) {
    const { name, text } = explain(e);
    if (mode === "spend" && (name === "OverDailyLimit" || name === "NotAuthorized")) addEntry({ kind: "blocked", text: `Everyday key tried ${xlm(amount)} XLM` });
    setResult(out, "bad", esc(text));
  } finally {
    busy(btn, false); drawRecent(); refresh();
  }
}

/** One quantum-key action, with the lattice as live status. */
async function quantum(action, params, { btn, out, lattice }) {
  const key = await unlockPq(); // throws if cancelled or wrong
  const lc = lattice ? latticeController(lattice) : null;
  const cap = $("[data-lat-text]");
  busy(btn, true, "Verifying…");
  lc?.verifying();
  if (cap && lattice) cap.textContent = "Signing and verifying…";
  setResult(out, "wait", "Signing with ML-DSA-44, then Stellar verifies the signature…");
  try {
    const o = owner();
    const r = await serial(() => V.pqAction(o.publicKey(), o, store.vaultId, key.secretKey, action, params));
    lc?.done(true);
    if (cap && lattice) cap.textContent = "Signature verified on Stellar";
    return r;
  } catch (e) {
    lc?.done(false);
    if (cap && lattice) cap.textContent = "Signature rejected";
    throw e;
  } finally {
    busy(btn, false);
  }
}

// ---------- activity ----------
function entryRow(e) {
  const when = new Date(e.t).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const map = {
    pq: [I.lattice, "q"], blocked: [I.block, "b"], deposit: [I.down, "in"], spend: [I.up, ""], deploy: [I.plus, ""],
  };
  const [icon, cls] = map[e.kind] || [I.info, ""];
  const amt = e.kind === "blocked" ? `<span class="item-amt b">Blocked</span>`
    : e.amount ? `<span class="item-amt ${e.dir === "in" ? "in" : ""}">${e.dir === "in" ? "+" : "−"}${xlm(e.amount)}</span>` : `<span class="item-amt"></span>`;
  const proof = /^[0-9a-f]{64}$/.test(e.hash || "") ? `<a class="txh" href="${txLink(e.hash)}" target="_blank" rel="noopener">${e.hash.slice(0, 8)}</a>` : "";
  return `<div class="item"><span class="ico ${cls}">${icon}</span><div class="item-main"><b>${esc(e.text)}</b><span>${when}${proof}</span></div>${amt}</div>`;
}
// ---------- on-chain activity ----------
let chainEntries = null; // null until the first successful read
let activityAt = 0;
let activityLoading = null;

function eventToEntry(e) {
  const t = Date.parse(e.at) || Date.now();
  const amount = e.data?.amount != null ? String(e.data.amount) : undefined;
  switch (e.name) {
    case "vault_opened": return { t, kind: "deploy", text: `Vault opened, ${xlm(e.data.daily_limit, 0)} XLM daily allowance`, hash: e.txHash };
    case "deposit": return { t, kind: "deposit", text: "Deposit", amount, dir: "in", hash: e.txHash };
    case "spend": {
      const to = String(e.topics[0] || "");
      return { t, kind: "spend", text: to === store.thief ? "Thief spent with the everyday key" : `Everyday spend to ${short(to)}`, amount, dir: "out", hash: e.txHash };
    }
    case "quantum_withdraw": return { t, kind: "pq", text: `Quantum withdrawal to ${short(String(e.topics[0] || ""))}`, amount, dir: "out", hash: e.txHash };
    case "daily_key_changed": return { t, kind: "pq", text: "Everyday key replaced", hash: e.txHash };
    case "limit_changed": {
      const l = BigInt(e.data.daily_limit);
      return { t, kind: "pq", text: l === 0n ? "Everyday key frozen" : `Allowance set to ${xlm(l, 0)} XLM`, hash: e.txHash };
    }
    default: return null;
  }
}

/** Reads the vault's history from its events on Stellar (throttled). */
function loadActivity(force = false) {
  if (!hasVault()) return Promise.resolve();
  if (activityLoading) return activityLoading;
  if (!force && Date.now() - activityAt < 8000) return Promise.resolve();
  const vault = store.vaultId;
  activityLoading = V.vaultEvents(vault, store.createdLedger)
    .then((evs) => {
      if (store.vaultId !== vault) return;
      chainEntries = evs.map(eventToEntry).filter(Boolean);
      activityAt = Date.now();
      drawRecent(); drawActivity();
    })
    .catch(() => {})
    .finally(() => { activityLoading = null; });
  return activityLoading;
}

/** Chain history, plus what only this browser knows (blocked attempts never reach the chain). */
function activityEntries() {
  const local = store.entries || [];
  if (!chainEntries) return local;
  const onChain = new Set(chainEntries.map((e) => e.hash));
  const extra = local.filter((e) => !e.hash || !onChain.has(e.hash));
  return [...chainEntries, ...extra].sort((a, b) => b.t - a.t);
}

function drawRecent() {
  const el = $("[data-recent]");
  if (!el) return;
  const rows = activityEntries().slice(0, 6).map(entryRow);
  el.innerHTML = rows.length ? rows.join("") : `<p class="empty">Your transfers will show up here.</p>`;
}
function drawActivity() {
  const el = $("[data-all]");
  if (!el) return;
  const rows = activityEntries().map(entryRow);
  el.innerHTML = rows.length ? rows.join("") : `<p class="empty">Your transfers will show up here.</p>`;
}
function viewActivity() {
  $("#content").innerHTML = `
    ${pageHead("Activity", "Everything that happened in this vault.")}
    <section class="card">
      <div class="card-head"><div><h2>All activity</h2><p>Read from the vault's events on Stellar. Blocked attempts never reach the chain, so this browser keeps those.</p></div>${ext(contractLink(store.vaultId), "Contract on Stellar Expert")}</div>
      <div class="list" data-all></div>
    </section>`;
  bindHead();
  drawActivity();
}

// ---------- security ----------
function viewSecurity() {
  $("#content").innerHTML = `
    ${pageHead("Security", "See what a stolen key can do, and how the quantum key stops it.")}
    <div class="grid">
      <div class="stack">
        <section class="card">
          <div class="status" data-status><span class="big">${I.shield}</span><div><h2 data-status-title>Checking…</h2><p class="sub small" data-status-text></p></div></div>
        </section>
        <section class="card">
          <div class="card-head"><div><h2>Steal test</h2><p>Pretend someone copied your everyday key.</p></div></div>
          <div class="duel">
            <div class="side-card thief">
              <h3>Thief</h3>
              <ol id="thief-log"><li>${isPasskey() ? "Has your unlocked phone, so they can pass the Face ID or fingerprint check. You'll be asked to confirm, playing the thief." : "Has a copy of your everyday key."}</li></ol>
              <div class="row"><button class="btn danger sm" id="run-theft">Run the theft</button></div>
            </div>
            <div class="side-card you">
              <h3>You, with the quantum key</h3>
              <ol id="owner-log"><li>Waiting for the theft.</li></ol>
              <div class="row">
                <button class="btn primary sm" id="freeze">${I.lock}Freeze key</button>
                <button class="btn outline sm" id="rotate">${I.swap}Replace key</button>
              </div>
            </div>
          </div>
          <p class="result" id="steal-result"></p>
        </section>
      </div>
      <div class="stack">
        <section class="card">
          <div class="card-head"><div><h2>Daily allowance</h2><p>How much the everyday key can spend per day. Only the quantum key can change it.</p></div></div>
          <form class="inline-form" id="limit-form" novalidate>
            <div class="field"><label for="limit-amt">New allowance</label><div class="input-wrap"><input id="limit-amt" inputmode="decimal" placeholder="100" /><span class="suffix">XLM</span></div></div>
            <button class="btn primary" type="submit">Sign and update</button>
          </form>
          <p class="hint" style="margin-top:8px">Set it to 0 to freeze the everyday key.</p>
          <p class="result" id="limit-result"></p>
        </section>
        <section class="card">
          <div class="card-head"><div><h2>Every lock on your vault</h2><p>What stands between a thief and your money.</p></div></div>
          <div class="list locks">
            <div class="item"><span class="ico q">${I.fingerprint}</span><div class="item-main"><b>Your face never leaves your phone</b><span>Face ID or your fingerprint unlocks a passkey inside your device's secure chip. This site only ever gets a signature.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.shield}</span><div class="item-main"><b>A photo or copy of your face is useless</b><span>The vault checks the signature, not a face. It only exists inside your device, and the contract demands that Face ID, fingerprint or PIN actually verified you.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.lock}</span><div class="item-main"><b>Tied to this website</b><span>Approvals made on a lookalike or phishing site are rejected by the wallet contract.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.key}</span><div class="item-main"><b>One payment per approval</b><span>Each signature covers one exact payment and expires, so it can't be replayed or changed.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.swap}</span><div class="item-main"><b>The allowance refills slowly</b><span>It tops up over 24 hours, so there's no midnight reset to double-dip.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.lattice}</span><div class="item-main"><b>Big moves need two secrets</b><span>Your vault password unlocks the quantum key, and Stellar verifies its ML-DSA signature on-chain.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.lock}</span><div class="item-main"><b>It locks itself</b><span>The quantum key locks after 5 minutes or when you leave the tab. Wrong passwords trigger a growing wait.</span></div><span></span></div>
            <div class="item"><span class="ico q">${I.download}</span><div class="item-main"><b>Encrypted backups</b><span>Backup files are useless without their password.</span></div><span></span></div>
          </div>
        </section>
      </div>
    </div>`;
  bindHead();
  $("#run-theft").onclick = runTheft;
  $("#freeze").onclick = freeze;
  $("#rotate").onclick = rotate;
  $("#limit-form").onsubmit = onLimit;
  refresh();
}

const logTo = (sel, cls, text) => { const li = document.createElement("li"); li.className = cls; li.textContent = text; $(sel)?.append(li); };

async function runTheft() {
  const btn = $("#run-theft"), out = $("#steal-result");
  busy(btn, true, "Stealing…"); setResult(out, "wait", "");
  try {
    if (!store.thief) { const t = Keypair.random(); await V.fund(t.publicKey()); store.thief = t.publicKey(); save(); }
    const cur = await V.vaultInfo(owner().publicKey(), store.vaultId);
    const remaining = BigInt(cur.available);
    if (remaining > 0n) {
      const r = await serial(() => spendDaily(store.thief, remaining));
      addEntry({ kind: "spend", text: "Thief took the rest of today's allowance", amount: remaining.toString(), dir: "out", hash: r.hash });
      logTo("#thief-log", "ok", `Took ${xlm(remaining, 0)} XLM, the allowance available right now.`);
    } else {
      logTo("#thief-log", "ok", "The allowance is already used up.");
    }
    const grab = BigInt(cur.balance) > remaining ? BigInt(cur.balance) - remaining : 1000n * V.STROOPS;
    try {
      await serial(() => spendDaily(store.thief, grab));
      logTo("#thief-log", "bad", "Drained the vault. This should never happen.");
    } catch (e) {
      const { name } = explain(e);
      addEntry({ kind: "blocked", text: `Thief tried to take ${xlm(grab, 0)} XLM` });
      logTo("#thief-log", "bad", name === "OverDailyLimit" ? "Tried to take everything. Blocked by the allowance." : `Tried to take everything. Blocked (${name}).`);
    }
    lockPq(); // the thief has your phone, not your vault password
    if (store.pqEnc) {
      try {
        await decryptSeed(store.pqEnc, "guess-" + crypto.getRandomValues(new Uint32Array(1))[0]);
        logTo("#thief-log", "bad", "Unlocked the quantum key. This should never happen.");
      } catch {
        addEntry({ kind: "blocked", text: "Thief tried a quantum withdrawal without the vault password" });
        logTo("#thief-log", "bad", "Tried a quantum withdrawal. Blocked: it needs your vault password.");
      }
    }
    const ol = $("#owner-log"); if (ol) ol.innerHTML = "<li>Everything above the allowance is safe. Freeze or replace the key.</li>";
  } catch (e) {
    setResult(out, "bad", esc(explain(e).text));
  } finally { busy(btn, false); refresh(); }
}

async function freeze() {
  const out = $("#steal-result");
  try {
    const r = await quantum("set_limit", [0n], { btn: $("#freeze"), out });
    addEntry({ kind: "pq", text: "Everyday key frozen", hash: r.hash });
    logTo("#owner-log", "done", "Froze the everyday key with a quantum signature.");
    setResult(out, "ok", `Frozen. ${ext(txLink(r.hash), "View transaction")}`);
  } catch (e) { setResult(out, "bad", esc(explain(e).text)); }
  finally { refresh(); }
}

async function rotate() {
  const out = $("#steal-result"), btn = $("#rotate");
  try {
    busy(btn, true, isPasskey() ? "Confirm on device…" : "New key…");
    setResult(out, "wait", isPasskey() ? "Creating a new passkey. Your device will ask you to confirm." : "Creating a new everyday key…");
    const fresh = await serial(() => makeDailyKey(isPasskey() ? "passkey" : "key"));
    busy(btn, false);
    const oldKey = dailyAddress();
    const r = await quantum("set_daily_key", [fresh.address], { btn, out });
    fresh.apply(); save();
    addEntry({ kind: "pq", text: `Everyday key replaced (old ${short(oldKey)})`, hash: r.hash });
    logTo("#owner-log", "done", "Replaced the everyday key. The stolen one is useless now.");
    let note = "";
    if (BigInt(store.limit || 0) === 0n) {
      const r2 = await quantum("set_limit", [DEFAULT_LIMIT], { btn, out });
      addEntry({ kind: "pq", text: "Allowance restored to 100 XLM", hash: r2.hash });
      logTo("#owner-log", "done", "Restored the 100 XLM allowance for the new key.");
      note = " Allowance restored.";
    }
    setResult(out, "ok", `New everyday key in place.${note} ${ext(txLink(r.hash), "View transaction")}`);
    toast("Back up your keys again: the everyday key changed");
  } catch (e) {
    busy(btn, false);
    setResult(out, "bad", esc(explain(e).text));
  } finally { refresh(); }
}

async function onLimit(ev) {
  ev.preventDefault();
  const out = $("#limit-result"), btn = $("#limit-form button");
  const raw = $("#limit-amt").value.trim();
  const limit = raw === "0" ? 0n : parseXlm(raw);
  if (limit === null) return setResult(out, "bad", "Enter an allowance, like 100. Use 0 to freeze the everyday key.");
  try {
    const r = await quantum("set_limit", [limit], { btn, out });
    addEntry({ kind: "pq", text: limit === 0n ? "Everyday key frozen" : `Allowance set to ${xlm(limit, 0)} XLM`, hash: r.hash });
    setResult(out, "ok", `Allowance updated. ${ext(txLink(r.hash), "View transaction")}`);
    const la = $("#limit-amt"); if (la) la.value = "";
  } catch (e) { setResult(out, "bad", esc(explain(e).text)); }
  finally { refresh(); }
}

// ---------- keys ----------
function viewKeys() {
  $("#content").innerHTML = `
    ${pageHead("Keys", "Your keys live in this browser only.")}
    <div class="grid">
      <section class="card">
        <div class="card-head"><div><h2>Key details</h2></div></div>
        <dl class="kv">
          <dt>Vault contract</dt><dd class="mono">${ext(contractLink(store.vaultId), store.vaultId)}</dd>
          <dt>Everyday key</dt><dd>${isPasskey() ? `<span class="pill">${I.fingerprint}Passkey</span> <span class="mono">${ext(contractLink(store.passkey.wallet), store.passkey.wallet)}</span>` : `<span class="pill">${I.key}Browser key</span> <span class="mono" data-daily-key>${daily().publicKey()}</span>`}</dd>
          <dt>Quantum key</dt><dd><span class="mono">ML-DSA-44, fingerprint ${V.fingerprint(pqPublicKey())}</span><br><span class="small sub" data-lockstate>${pqCache ? "Unlocked for 5 minutes" : "Locked"}</span> <button class="btn outline sm" id="lock-now" style="margin-left:8px">Lock now</button></dd>
          <dt>Fee account</dt><dd><span class="mono">${owner().publicKey()}</span><br><span class="small sub">Pays network fees. It's a hot account: send big withdrawals to your own wallet.</span></dd>
          <dt>Signatures used</dt><dd data-nonce-text>—</dd>
        </dl>
        <div class="warn">${I.alert}<span>Clearing this browser without a backup loses the quantum key, and anything above the daily allowance stays locked for good.</span></div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2>Backup and restore</h2><p>The backup is locked with a password you choose. ${isPasskey() ? "Your passkey itself stays on your device and syncs with your phone or computer account." : ""}</p></div></div>
        <div class="stack" style="gap:10px">
          <button class="btn primary block" data-backup>${I.lock}Download encrypted backup</button>
          <label class="btn outline block" for="restore-file" tabindex="0" id="restore-label">${I.upload}Restore another vault</label>
          <input type="file" id="restore-file" accept="application/json,.json" hidden />
          <button class="btn danger block" id="forget">Remove vault from this browser</button>
        </div>
        <p class="result" id="keys-result"></p>
      </section>
    </div>`;
  bindHead();
  document.querySelectorAll("#content [data-backup]").forEach((b) => (b.onclick = backup));
  $("#lock-now").onclick = () => { lockPq(); toast("Quantum key locked"); };
  $("#restore-file").onchange = restoreFromFile;
  $("#restore-label").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#restore-file").click(); } };
  $("#forget").onclick = () => {
    if (!confirm("Remove this vault from this browser? Without a backup file you can't get its quantum key back.")) return;
    localStorage.removeItem(KEY); store = {}; navigate("");
  };
  refresh();
}

// ---------- live data ----------
let refreshSeq = 0;
let retryTimer = null;
async function refresh() {
  if (!hasVault()) return;
  const mine = ++refreshSeq;
  clearTimeout(retryTimer);
  let data;
  try {
    data = await V.vaultInfo(owner().publicKey(), store.vaultId);
  } catch {
    if (mine !== refreshSeq || !hasVault()) return;
    const a = $("[data-allow]"); if (a) a.textContent = "Can't reach Stellar testnet. Retrying…";
    retryTimer = setTimeout(refresh, 5000); // only ever one retry pending
    return;
  }
  if (mine !== refreshSeq || !hasVault()) return; // a newer refresh started: drop this answer
  info = data;
  loadActivity(true);
  const limit = BigInt(info.daily_limit), left = BigInt(info.available), spent = limit > left ? limit - left : 0n;
  store.limit = limit.toString(); save();
  const frozen = limit === 0n;
  const set = (sel, html) => document.querySelectorAll(sel).forEach((el) => (el.innerHTML = html));
  set("[data-bal]", xlm(info.balance));
  const pct = limit > 0n ? Math.min(100, Number((spent * 1000n) / limit) / 10) : 100;
  const track = $("[data-track]");
  if (track) { track.firstElementChild.style.width = `${pct}%`; track.classList.toggle("full", pct >= 100); }
  set("[data-allow]", frozen ? "Everyday key frozen" : `${xlm(left, 0)} of ${xlm(limit, 0)} XLM available now`);
  set("[data-reset]", frozen ? "" : "Refills over 24 hours");
  set("[data-left]", frozen ? "0 XLM" : `${xlm(left, 0)} XLM`);
  const pct2 = limit > 0n ? Math.min(100, Number((left * 1000n) / limit) / 10) : 0;
  if (track) { track.firstElementChild.style.width = `${pct2}%`; track.classList.toggle("full", pct2 <= 0); }
  set("[data-left-inline]", xlm(left, 0));
  const ks = $("[data-keystate]");
  if (ks) { ks.textContent = frozen ? "Frozen" : "Active"; ks.className = frozen ? "bad" : "ok"; }
  set("[data-nonce]", String(info.nonce));
  set("[data-nonce-text]", `${info.nonce} quantum ${Number(info.nonce) === 1 ? "signature" : "signatures"}, each usable once`);
  if (!isPasskey()) set("[data-daily-key]", info.daily_key);
  const st = $("[data-status]");
  if (st) {
    st.className = `status ${frozen ? "frozen" : "ok"}`;
    $("[data-status-title]").textContent = frozen ? "Everyday key is frozen" : "Vault is protected";
    $("[data-status-text]").textContent = frozen
      ? "Only quantum-signed actions can move funds until you set an allowance again."
      : `The everyday key can spend ${xlm(left, 0)} XLM right now. Everything else needs the quantum key and your vault password.`;
  }
  drawRecent();
}

let netTimer = null;
async function pingNetwork() {
  if (document.hidden || !hasVault()) return;
  try {
    const l = await V.server.getLatestLedger();
    document.querySelectorAll("[data-net-dot]").forEach((d) => (d.className = "dot live"));
    document.querySelectorAll("[data-net-text]").forEach((d) => (d.textContent = `Testnet, ledger ${l.sequence.toLocaleString("en-US")}`));
  } catch {
    document.querySelectorAll("[data-net-dot]").forEach((d) => (d.className = "dot down"));
    document.querySelectorAll("[data-net-text]").forEach((d) => (d.textContent = "Testnet unreachable"));
  }
}

// ---------- backup ----------
async function backup() {
  const pw = await askPassword({
    title: "Protect your backup",
    text: "Choose a password. You'll need it to restore this vault. Nobody can reset it for you.",
    confirm: true,
    submitLabel: "Download backup",
  });
  if (pw === null) return;
  const secret = {
    owner: store.owner, dailyType: store.dailyType || "key", daily: store.daily, passkey: store.passkey,
    pqEnc: store.pqEnc, pqPub: store.pqPub, pqSeed: store.pqSeed, limit: store.limit, createdLedger: store.createdLedger, thief: store.thief, entries: store.entries || [],
  };
  const file = await encryptBackup(secret, pw, { network: "testnet", vaultId: store.vaultId, createdAt: new Date().toISOString() });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  a.download = `strongroom-backup-${store.vaultId.slice(0, 6)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("Encrypted backup downloaded");
}

// ---------- routing ----------
let routedVault = null;
function route() {
  if (store.vaultId !== routedVault) { chainEntries = null; activityAt = 0; routedVault = store.vaultId; }
  if (!hasVault()) { clearInterval(netTimer); netTimer = null; clearTimeout(retryTimer); return renderLanding(); }
  const page = currentPage();
  document.title = `${PAGES.find((p) => p.id === page).label} · Strongroom`;
  renderShell(page);
  pingNetwork();
  if (!netTimer) netTimer = setInterval(pingNetwork, 15000);
  window.scrollTo(0, 0);
}
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => { if (!document.hidden && hasVault()) { pingNetwork(); refresh(); } });
route();
