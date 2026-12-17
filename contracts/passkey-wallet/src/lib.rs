#![no_std]
//! Passkey wallet: a minimal Stellar custom account controlled by a passkey
//! (Face ID, Touch ID, fingerprint, Windows Hello), via WebAuthn and the
//! secp256r1 host function.
//!
//! Strongroom uses it as a vault's everyday key: when the vault calls
//! `daily_key.require_auth()`, Soroban runs this contract's `__check_auth`,
//! which checks the WebAuthn assertion the browser produced.
//!
//! The wallet only authorizes contract calls. It refuses to authorize
//! deploying contracts.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    Bytes, BytesN, Env, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum WalletError {
    /// The WebAuthn client data doesn't carry this payload as its challenge.
    ChallengeMismatch = 1,
    /// Authenticator data is too short or the user-presence flag is off.
    BadAuthenticatorData = 2,
    /// Client data is missing or too long.
    BadClientData = 3,
    /// The wallet only authorizes contract calls.
    ContextNotAllowed = 4,
}

/// One WebAuthn assertion, as returned by `navigator.credentials.get()`.
/// `signature` is the raw r||s form with a low s.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebAuthnSignature {
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
    pub signature: BytesN<64>,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    PublicKey,
}

const MAX_CLIENT_DATA: usize = 1024;
const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const CHALLENGE_KEY: &[u8] = b"\"challenge\":\"";

/// base64url (no padding) of 32 bytes is 43 characters.
fn b64url_32(input: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    let mut o = 0;
    let mut i = 0;
    while i < 30 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | input[i + 2] as u32;
        out[o] = B64URL[(n >> 18) as usize & 63];
        out[o + 1] = B64URL[(n >> 12) as usize & 63];
        out[o + 2] = B64URL[(n >> 6) as usize & 63];
        out[o + 3] = B64URL[n as usize & 63];
        o += 4;
        i += 3;
    }
    // last 2 bytes -> 3 characters
    let n = ((input[30] as u32) << 16) | ((input[31] as u32) << 8);
    out[o] = B64URL[(n >> 18) as usize & 63];
    out[o + 1] = B64URL[(n >> 12) as usize & 63];
    out[o + 2] = B64URL[(n >> 6) as usize & 63];
    out
}

fn contains_challenge(client_data: &[u8], challenge: &[u8; 43]) -> bool {
    let need = CHALLENGE_KEY.len() + 43 + 1;
    if client_data.len() < need {
        return false;
    }
    for start in 0..=(client_data.len() - need) {
        let w = &client_data[start..start + need];
        if &w[..CHALLENGE_KEY.len()] == CHALLENGE_KEY
            && &w[CHALLENGE_KEY.len()..CHALLENGE_KEY.len() + 43] == challenge
            && w[need - 1] == b'"'
        {
            return true;
        }
    }
    false
}

#[contract]
pub struct PasskeyWallet;

#[contractimpl]
impl PasskeyWallet {
    /// `public_key` is the passkey's uncompressed P-256 point (0x04 || x || y).
    pub fn __constructor(env: Env, public_key: BytesN<65>) {
        env.storage().instance().set(&Key::PublicKey, &public_key);
        env.storage().instance().extend_ttl(17_280 * 7, 17_280 * 30);
    }

    pub fn public_key(env: Env) -> BytesN<65> {
        env.storage().instance().get(&Key::PublicKey).unwrap()
    }
}

#[contractimpl]
impl CustomAccountInterface for PasskeyWallet {
    type Signature = WebAuthnSignature;
    type Error = WalletError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        sig: WebAuthnSignature,
        auth_contexts: Vec<Context>,
    ) -> Result<(), WalletError> {
        for ctx in auth_contexts.iter() {
            if !matches!(ctx, Context::Contract(_)) {
                return Err(WalletError::ContextNotAllowed);
            }
        }

        // Authenticator data: 32-byte rpIdHash, 1 flag byte, 4-byte counter.
        if sig.authenticator_data.len() < 37 {
            return Err(WalletError::BadAuthenticatorData);
        }
        let flags = sig.authenticator_data.get(32).unwrap_or(0);
        if flags & 0x01 == 0 {
            return Err(WalletError::BadAuthenticatorData); // user not present
        }

        // The client data must name this exact payload as its challenge.
        let len = sig.client_data_json.len() as usize;
        if len == 0 || len > MAX_CLIENT_DATA {
            return Err(WalletError::BadClientData);
        }
        let mut buf = [0u8; MAX_CLIENT_DATA];
        sig.client_data_json.copy_into_slice(&mut buf[..len]);
        let challenge = b64url_32(&signature_payload.to_array());
        if !contains_challenge(&buf[..len], &challenge) {
            return Err(WalletError::ChallengeMismatch);
        }

        // WebAuthn signs authenticatorData || sha256(clientDataJSON).
        let mut signed = sig.authenticator_data.clone();
        let cd_hash = env.crypto().sha256(&sig.client_data_json);
        signed.append(&Bytes::from_array(&env, &cd_hash.to_array()));
        let digest = env.crypto().sha256(&signed);

        let pk: BytesN<65> = env.storage().instance().get(&Key::PublicKey).unwrap();
        env.crypto().secp256r1_verify(&pk, &digest, &sig.signature); // panics if invalid
        env.storage().instance().extend_ttl(17_280 * 7, 17_280 * 30);
        Ok(())
    }
}

#[cfg(test)]
mod test;
