// Passkeys (Face ID, Touch ID, fingerprint, Windows Hello) through WebAuthn.
// The passkey's P-256 public key goes into a PasskeyWallet contract; its
// assertions authorize the vault's everyday spends.
import { xdr } from "@stellar/stellar-sdk";

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = N >> 1n;

export const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromB64url = (s) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

export const passkeysSupported = () =>
  typeof window !== "undefined" && !!window.PublicKeyCredential && !!navigator.credentials?.create;

/** Creates a passkey and returns its id and uncompressed P-256 public key (65 bytes). */
export async function createPasskey(label = "Strongroom vault") {
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "Strongroom" },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], // ES256 (P-256)
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      attestation: "none",
      timeout: 120000,
    },
  });
  const spki = new Uint8Array(cred.response.getPublicKey());
  const publicKey = spki.slice(spki.length - 65); // SPKI for P-256 ends with 0x04 || x || y
  if (publicKey[0] !== 0x04) throw new Error("This passkey doesn't use a P-256 key.");
  return { credentialId: b64url(cred.rawId), publicKey };
}

/** DER ECDSA signature -> 64-byte r||s with low s (what Soroban expects). */
export function derToRawLowS(der) {
  const d = new Uint8Array(der);
  let i = 2;
  if (d[1] & 0x80) i += d[1] & 0x7f;
  const readInt = () => {
    if (d[i++] !== 0x02) throw new Error("Bad signature");
    const len = d[i++];
    const v = d.slice(i, i + len);
    i += len;
    return BigInt("0x" + (hex(v) || "0"));
  };
  const r = readInt();
  let s = readInt();
  if (s > HALF_N) s = N - s;
  const to32 = (n) => n.toString(16).padStart(64, "0").match(/.{2}/g).map((x) => parseInt(x, 16));
  return new Uint8Array([...to32(r), ...to32(s)]);
}

/** Asks the passkey to sign a 32-byte payload; returns the WebAuthnSignature ScVal for the wallet. */
export async function passkeySign(credentialId, payload) {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: new Uint8Array(payload),
      allowCredentials: [{ type: "public-key", id: fromB64url(credentialId) }],
      userVerification: "preferred",
      timeout: 120000,
    },
  });
  const r = a.response;
  const entry = (k, v) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: xdr.ScVal.scvBytes(Buffer.from(v)) });
  // contracttype struct -> map with keys in alphabetical order
  return xdr.ScVal.scvMap([
    entry("authenticator_data", new Uint8Array(r.authenticatorData)),
    entry("client_data_json", new Uint8Array(r.clientDataJSON)),
    entry("signature", derToRawLowS(r.signature)),
  ]);
}
