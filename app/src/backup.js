// Password-protected backups: PBKDF2-SHA256 (310,000 rounds) -> AES-256-GCM.
const ITER = 310000;
const enc = new TextEncoder();
const toB64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptBackup(secret, password, meta) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITER);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(secret)));
  return {
    app: "strongroom", v: 2, ...meta,
    kdf: { name: "PBKDF2-SHA256", iterations: ITER, salt: toB64(salt) },
    cipher: { name: "AES-256-GCM", iv: toB64(iv), data: toB64(data) },
    note: "Encrypted Strongroom backup. You need its password to restore it.",
  };
}

export async function decryptBackup(file, password) {
  const key = await deriveKey(password, fromB64(file.kdf.salt), file.kdf.iterations);
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(file.cipher.iv) }, key, fromB64(file.cipher.data));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error("Wrong password, or the file was changed.");
  }
}

/** Small modal asking for a password. Resolves to the password, or null if cancelled. */
export function askPassword({ title, text, confirm = false, submitLabel = "Continue" }) {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "modal";
    d.innerHTML = `
      <form method="dialog" novalidate>
        <h2></h2>
        <p class="sub small" data-text></p>
        <div class="field"><label for="pw1">Password</label><input id="pw1" type="password" autocomplete="${confirm ? "new-password" : "current-password"}" /></div>
        ${confirm ? `<div class="field"><label for="pw2">Repeat password</label><input id="pw2" type="password" autocomplete="new-password" /></div>` : ""}
        <p class="result bad" data-err></p>
        <div class="row" style="justify-content:flex-end">
          <button class="btn outline" value="cancel" type="button" data-cancel>Cancel</button>
          <button class="btn primary" type="submit" data-ok></button>
        </div>
      </form>`;
    d.querySelector("h2").textContent = title;
    d.querySelector("[data-text]").textContent = text || "";
    d.querySelector("[data-ok]").textContent = submitLabel;
    document.body.append(d);
    const err = d.querySelector("[data-err]");
    const done = (v) => { d.close(); d.remove(); resolve(v); };
    d.querySelector("[data-cancel]").onclick = () => done(null);
    d.addEventListener("cancel", (e) => { e.preventDefault(); done(null); });
    d.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const a = d.querySelector("#pw1").value;
      if (confirm && a.length < 8) { err.textContent = "Use at least 8 characters."; return; }
      if (!a) { err.textContent = "Enter the password."; return; }
      if (confirm && a !== d.querySelector("#pw2").value) { err.textContent = "The passwords don't match."; return; }
      done(a);
    };
    d.showModal();
    d.querySelector("#pw1").focus();
  });
}

// ---------- vault password: the quantum key is stored encrypted ----------
export const encryptSeed = async (seedHex, password) => {
  const f = await encryptBackup({ seed: seedHex }, password, {});
  return { kdf: f.kdf, cipher: f.cipher };
};
export const decryptSeed = async (enc, password) => (await decryptBackup(enc, password)).seed;
