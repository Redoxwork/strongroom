import "./polyfill.js";
import "./styles.css";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import * as V from "../../client/vault.js";
import { latticeSvg, latticeController } from "./lattice.js";
import { I, mark } from "./icons.js";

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
const hasVault = () => !!(store.vaultId && store.owner && store.daily && store.pqSeed);
const owner = () => Keypair.fromSecret(store.owner);
const daily = () => Keypair.fromSecret(store.daily);
const pq = () => V.newQuantumKey(hexToBytes(store.pqSeed));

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
  OverDailyLimit: "Blocked: that's more than what's left of today's allowance. Use a quantum withdrawal for bigger amounts.",
  BadNonce: "Blocked: that quantum signature was already used.",
  QuantumSignatureInvalid: "Blocked: the signature doesn't match this vault's quantum key.",
  NotAuthorized: "Blocked: this key isn't allowed to spend from the vault any more.",
  BadAmount: "Enter an amount above zero.",
  BadLimit: "The allowance can't be negative.",
};
const explain = (e) => {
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
          <p>Spend small amounts with a normal key. Anything bigger needs a post-quantum ML-DSA signature, and Stellar checks it on-chain before a single lumen moves.</p>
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
      <div class="feature"><span class="ico">${I.key}</span><h2>Everyday key</h2><p>A normal Stellar key for quick payments, capped by a daily allowance you choose.</p></div>
      <div class="feature"><span class="ico q">${I.lattice}</span><h2>Quantum key</h2><p>An ML-DSA-44 key made in your browser. Stellar verifies its signature inside the contract using Protocol 30.</p></div>
      <div class="feature"><span class="ico">${I.shield}</span><h2>Built-in recovery</h2><p>A stolen everyday key can only take what's left of today. The quantum key freezes or replaces it.</p></div>
    </section>

    <section class="how">
      <h2>How it works</h2>
      <ol class="steps">
        <li><b>Open a vault</b><span>You get your own vault contract, a quantum key and 1,000 test XLM in about half a minute.</span></li>
        <li><b>Spend day to day</b><span>Small payments use the everyday key, with no extra steps.</span></li>
        <li><b>Sign the big moves</b><span>Large withdrawals and key changes need the quantum key, and each signature works once.</span></li>
      </ol>
    </section>
  </main>
  <footer class="land-foot"><span>Testnet only. The contract is not audited, so don't use it for real money.</span><a href="${REPO}" target="_blank" rel="noopener">Source code</a></footer>`;
  $("#create").onclick = renderCreating;
  $("#restore-label").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#restore-file").click(); } };
  $("#restore-file").onchange = restoreFromFile;
}

async function restoreFromFile(ev) {
  const out = $("#restore-result") || $("#keys-result");
  const file = ev.target.files[0];
  if (!file) return;
  try {
    const b = JSON.parse(await file.text());
    if (b.app !== "strongroom" || !StrKey.isValidContract(b.vaultId) || !StrKey.isValidEd25519SecretSeed(b.owner) ||
        !StrKey.isValidEd25519SecretSeed(b.daily) || !/^[0-9a-f]{64}$/.test(b.pqSeed)) throw new Error();
    store = { vaultId: b.vaultId, owner: b.owner, daily: b.daily, pqSeed: b.pqSeed, limit: b.limit, entries: b.entries || [] };
    save();
    navigate("#overview");
    toast("Vault restored");
  } catch {
    setResult(out, "bad", "That file isn't a Strongroom backup.");
  }
}

// ---------- create ----------
async function renderCreating() {
  const steps = [
    ["fund", "Create two funded test accounts"],
    ["pq", "Generate your quantum key in this browser"],
    ["deploy", "Deploy your vault contract"],
    ["deposit", "Deposit 1,000 test XLM"],
  ];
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
    const o = Keypair.random(), d = Keypair.random();
    set("fund", "active");
    await Promise.all([V.fund(o.publicKey()), V.fund(d.publicKey())]);
    set("fund", "done");

    current = "pq"; set("pq", "active");
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const key = V.newQuantumKey(seed);
    set("pq", "done", `ML-DSA-44, fingerprint <span class="mono">${V.fingerprint(key.publicKey)}</span>`);

    current = "deploy"; set("deploy", "active");
    const wasm = new Uint8Array(await (await fetch(new URL("quantum_vault.wasm", document.baseURI))).arrayBuffer());
    const wasmHash = await V.ensureWasm(o.publicKey(), o, wasm);
    const { vaultId, hash } = await V.deployVault(o.publicKey(), o, wasmHash, { dailyKey: d.publicKey(), pqPublicKey: key.publicKey, limit: DEFAULT_LIMIT });
    store = { vaultId, owner: o.secret(), daily: d.secret(), pqSeed: bytesToHex(seed), limit: DEFAULT_LIMIT.toString(), entries: [] };
    addEntry({ kind: "deploy", text: "Vault opened, 100 XLM daily allowance", hash });
    set("deploy", "done", ext(contractLink(vaultId), `<span class="mono">${short(vaultId)}</span>`));

    current = "deposit"; set("deposit", "active");
    const dep = await V.deposit(o.publicKey(), o, vaultId, FIRST_DEPOSIT);
    addEntry({ kind: "deposit", text: "Deposit from main account", amount: FIRST_DEPOSIT.toString(), dir: "in", hash: dep.hash });
    set("deposit", "done");
    setTimeout(() => { navigate("#overview"); toast("Vault ready"); }, 500);
  } catch (e) {
    set(current, "error");
    setResult(out, "bad", `${esc(e.message || e)} <button class="btn outline sm" id="retry" style="margin-left:8px">Try again</button>`);
    $("#retry").onclick = renderCreating;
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
      <div class="allow-text"><span data-allow>Checking today's allowance…</span><span data-reset></span></div>
    </div>
    <div class="balance-actions">
      <button class="btn on-cobalt" data-jump="quantum">${I.lattice}Quantum withdraw</button>
      <button class="btn ghost-cobalt" data-jump="deposit">${I.down}Deposit</button>
    </div>
  </section>`;
}

function statsRow() {
  return `<div class="stats">
    <div class="stat"><span>Left today</span><b data-left>—</b></div>
    <div class="stat"><span>Everyday key</span><b data-keystate>—</b></div>
    <div class="stat"><span>Signatures</span><b data-nonce>—</b></div>
  </div>`;
}

// ---------- overview ----------
function viewOverview() {
  const ownerPk = owner().publicKey();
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
          <div class="card-head"><div><h2>Recent activity</h2><p>Every entry links to its transaction.</p></div><a href="#activity" class="small">See all</a></div>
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
  const left = info ? xlm(info.remaining_today, 0) : "…";
  const copy = {
    spend: [`${I.key}<span>Signed by your everyday key. Up to <b data-left-inline>${left}</b> XLM more today.</span>`, "Spend", false],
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
      busy(btn, true, "Sending…"); setResult(out, "wait", "Signing with your everyday key…");
      const d = daily();
      const r = await serial(() => V.spend(d.publicKey(), d, store.vaultId, to, amount));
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
  const lc = lattice ? latticeController(lattice) : null;
  const cap = $("[data-lat-text]");
  busy(btn, true, "Verifying…");
  lc?.verifying();
  if (cap && lattice) cap.textContent = "Signing and verifying…";
  setResult(out, "wait", "Signing with ML-DSA-44, then Stellar verifies the signature…");
  try {
    const o = owner();
    const r = await serial(() => V.pqAction(o.publicKey(), o, store.vaultId, pq().secretKey, action, params));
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
  const proof = e.hash ? `<a class="txh" href="${txLink(e.hash)}" target="_blank" rel="noopener">${e.hash.slice(0, 8)}</a>` : "";
  return `<div class="item"><span class="ico ${cls}">${icon}</span><div class="item-main"><b>${esc(e.text)}</b><span>${when}${proof}</span></div>${amt}</div>`;
}
function drawRecent() {
  const el = $("[data-recent]");
  if (!el) return;
  const rows = (store.entries || []).slice(0, 6).map(entryRow);
  el.innerHTML = rows.length ? rows.join("") : `<p class="empty">Your transfers will show up here.</p>`;
}
function drawActivity() {
  const el = $("[data-all]");
  if (!el) return;
  const rows = (store.entries || []).map(entryRow);
  el.innerHTML = rows.length ? rows.join("") : `<p class="empty">Your transfers will show up here.</p>`;
}
function viewActivity() {
  $("#content").innerHTML = `
    ${pageHead("Activity", "Everything this browser has done with the vault.")}
    <section class="card">
      <div class="card-head"><div><h2>All activity</h2><p>Blocked attempts never reach the chain, so they have no transaction.</p></div>${ext(contractLink(store.vaultId), "Contract on Stellar Expert")}</div>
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
              <ol id="thief-log"><li>Has a copy of your everyday key.</li></ol>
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
          <div class="card-head"><div><h2>Why this works</h2></div></div>
          <div class="list">
            <div class="item"><span class="ico q">${I.lattice}</span><div class="item-main"><b>Verified by Stellar</b><span>Protocol 30 checks ML-DSA inside the contract</span></div><span></span></div>
            <div class="item"><span class="ico">${I.lock}</span><div class="item-main"><b>One-time signatures</b><span>Each one is tied to this vault and a counter</span></div><span></span></div>
            <div class="item"><span class="ico">${I.shield}</span><div class="item-main"><b>Damage is capped</b><span>A stolen everyday key only reaches today's allowance</span></div><span></span></div>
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
    const remaining = BigInt(cur.remaining_today);
    const d = daily();
    if (remaining > 0n) {
      const r = await serial(() => V.spend(d.publicKey(), d, store.vaultId, store.thief, remaining));
      addEntry({ kind: "spend", text: "Thief took the rest of today's allowance", amount: remaining.toString(), dir: "out", hash: r.hash });
      logTo("#thief-log", "ok", `Took ${xlm(remaining, 0)} XLM, what was left of today's allowance.`);
    } else {
      logTo("#thief-log", "ok", "Today's allowance is already used up.");
    }
    const grab = BigInt(cur.balance) > remaining ? BigInt(cur.balance) - remaining : 1000n * V.STROOPS;
    try {
      await serial(() => V.spend(d.publicKey(), d, store.vaultId, store.thief, grab));
      logTo("#thief-log", "bad", "Drained the vault. This should never happen.");
    } catch (e) {
      const { name } = explain(e);
      addEntry({ kind: "blocked", text: `Thief tried to take ${xlm(grab, 0)} XLM` });
      logTo("#thief-log", "bad", name === "OverDailyLimit" ? "Tried to take everything. Blocked by the allowance." : `Tried to take everything. Blocked (${name}).`);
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
    busy(btn, true, "New key…");
    const fresh = Keypair.random();
    await V.fund(fresh.publicKey());
    busy(btn, false);
    const oldKey = daily().publicKey();
    const r = await quantum("set_daily_key", [fresh.publicKey()], { btn, out });
    store.daily = fresh.secret(); save();
    addEntry({ kind: "pq", text: `Everyday key replaced (old ${short(oldKey)})`, hash: r.hash });
    logTo("#owner-log", "done", "Replaced the everyday key. The stolen copy is useless now.");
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
          <dt>Everyday key</dt><dd class="mono" data-daily-key>${daily().publicKey()}</dd>
          <dt>Quantum key</dt><dd><span class="mono">ML-DSA-44, fingerprint ${V.fingerprint(pq().publicKey)}</span></dd>
          <dt>Main account</dt><dd class="mono">${owner().publicKey()}</dd>
          <dt>Signatures used</dt><dd data-nonce-text>—</dd>
        </dl>
        <div class="warn">${I.alert}<span>Clearing this browser without a backup loses the quantum key, and anything above the daily allowance stays locked for good.</span></div>
      </section>
      <section class="card">
        <div class="card-head"><div><h2>Backup and restore</h2><p>The backup file holds every key. Anyone with it controls the vault.</p></div></div>
        <div class="stack" style="gap:10px">
          <button class="btn primary block" data-backup>${I.download}Download backup</button>
          <label class="btn outline block" for="restore-file" tabindex="0" id="restore-label">${I.upload}Restore another vault</label>
          <input type="file" id="restore-file" accept="application/json,.json" hidden />
          <button class="btn danger block" id="forget">Remove vault from this browser</button>
        </div>
        <p class="result" id="keys-result"></p>
      </section>
    </div>`;
  bindHead();
  document.querySelectorAll("#content [data-backup]").forEach((b) => (b.onclick = backup));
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
  const limit = BigInt(info.daily_limit), spent = BigInt(info.spent_today), left = BigInt(info.remaining_today);
  store.limit = limit.toString(); save();
  const frozen = limit === 0n;
  const set = (sel, html) => document.querySelectorAll(sel).forEach((el) => (el.innerHTML = html));
  set("[data-bal]", xlm(info.balance));
  const pct = limit > 0n ? Math.min(100, Number((spent * 1000n) / limit) / 10) : 100;
  const track = $("[data-track]");
  if (track) { track.firstElementChild.style.width = `${pct}%`; track.classList.toggle("full", pct >= 100); }
  set("[data-allow]", frozen ? "Everyday key frozen" : `${xlm(spent, 0)} of ${xlm(limit, 0)} XLM used today`);
  set("[data-reset]", frozen ? "" : "Resets at 00:00 UTC");
  set("[data-left]", frozen ? "0 XLM" : `${xlm(left, 0)} XLM`);
  set("[data-left-inline]", xlm(left, 0));
  const ks = $("[data-keystate]");
  if (ks) { ks.textContent = frozen ? "Frozen" : "Active"; ks.className = frozen ? "bad" : "ok"; }
  set("[data-nonce]", String(info.nonce));
  set("[data-nonce-text]", `${info.nonce} quantum ${Number(info.nonce) === 1 ? "signature" : "signatures"}, each usable once`);
  set("[data-daily-key]", info.daily_key);
  const st = $("[data-status]");
  if (st) {
    st.className = `status ${frozen ? "frozen" : "ok"}`;
    $("[data-status-title]").textContent = frozen ? "Everyday key is frozen" : "Vault is protected";
    $("[data-status-text]").textContent = frozen
      ? "Only quantum-signed actions can move funds until you set an allowance again."
      : `The everyday key can spend ${xlm(left, 0)} more XLM today. Everything else needs the quantum key.`;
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
function backup() {
  const data = {
    app: "strongroom", network: "testnet", createdAt: new Date().toISOString(),
    vaultId: store.vaultId, owner: store.owner, daily: store.daily, pqSeed: store.pqSeed, limit: store.limit,
    entries: store.entries || [],
    warning: "Anyone with this file controls the vault. Testnet only.",
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = `strongroom-backup-${store.vaultId.slice(0, 6)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast("Backup downloaded");
}

// ---------- routing ----------
function route() {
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
