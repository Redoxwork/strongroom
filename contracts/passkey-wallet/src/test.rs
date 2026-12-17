extern crate std;
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    auth::ContractContext, testutils::Address as _, vec, Address, Bytes, BytesN, Env, IntoVal,
    Symbol,
};
use std::{format, string::String, vec::Vec as StdVec};

struct Passkey {
    sk: SigningKey,
}

impl Passkey {
    fn new(seed: u8) -> Self {
        let mut b = [seed; 32];
        b[0] = 1;
        Passkey { sk: SigningKey::from_bytes(&b.into()).unwrap() }
    }
    fn public_key(&self, env: &Env) -> BytesN<65> {
        let p = self.sk.verifying_key().to_encoded_point(false);
        BytesN::from_array(env, &p.as_bytes().try_into().unwrap())
    }
    /// Builds a WebAuthn assertion the way a browser does.
    fn assert(&self, env: &Env, payload: &[u8; 32], flags: u8, challenge_override: Option<String>) -> WebAuthnSignature {
        self.assert_full(env, payload, flags, challenge_override, "redoxwork.github.io", "webauthn.get")
    }
    fn assert_full(&self, env: &Env, payload: &[u8; 32], flags: u8, challenge_override: Option<String>, rp: &str, typ: &str) -> WebAuthnSignature {
        let mut auth_data = StdVec::from(Sha256::digest(rp.as_bytes()).as_slice());
        auth_data.push(flags);
        auth_data.extend_from_slice(&[0, 0, 0, 7]);
        let challenge = challenge_override.unwrap_or_else(|| URL_SAFE_NO_PAD.encode(payload));
        let cdj = format!(
            "{{\"type\":\"{typ}\",\"challenge\":\"{challenge}\",\"origin\":\"https://redoxwork.github.io\",\"crossOrigin\":false}}"
        );
        let mut msg = auth_data.clone();
        msg.extend_from_slice(&Sha256::digest(cdj.as_bytes()));
        let sig: Signature = self.sk.sign(&msg);
        let sig = sig.normalize_s().unwrap_or(sig);
        WebAuthnSignature {
            authenticator_data: Bytes::from_slice(env, &auth_data),
            client_data_json: Bytes::from_slice(env, cdj.as_bytes()),
            signature: BytesN::from_array(env, &sig.to_bytes().into()),
        }
    }
}

fn setup(pk: &Passkey) -> (Env, Address) {
    let env = Env::default();
    let rp = BytesN::from_array(&env, &Sha256::digest(b"redoxwork.github.io").into());
    let id = env.register(PasskeyWallet, (pk.public_key(&env), rp));
    (env, id)
}

fn call_ctx(env: &Env) -> soroban_sdk::Vec<Context> {
    vec![
        env,
        Context::Contract(ContractContext {
            contract: Address::generate(env),
            fn_name: Symbol::new(env, "spend"),
            args: vec![env, 5i128.into_val(env)],
        }),
    ]
}

fn check(env: &Env, id: &Address, payload: [u8; 32], sig: WebAuthnSignature) -> bool {
    env.try_invoke_contract_check_auth::<WalletError>(
        id,
        &BytesN::from_array(env, &payload),
        sig.into_val(env),
        &call_ctx(env),
    )
    .is_ok()
}

#[test]
fn base64url_matches_reference() {
    for seed in [0u8, 7, 255] {
        let mut p = [seed; 32];
        p[5] = 0xfb;
        p[31] = 0xff;
        assert_eq!(std::str::from_utf8(&b64url_32(&p)).unwrap(), URL_SAFE_NO_PAD.encode(p));
    }
}

#[test]
fn valid_passkey_assertion_passes() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    assert!(check(&env, &id, payload, pk.assert(&env, &payload, 0x05, None)));
}

#[test]
fn signature_for_other_payload_fails() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let sig = pk.assert(&env, &[1u8; 32], 0x05, None);
    assert!(!check(&env, &id, [2u8; 32], sig));
}

#[test]
fn wrong_passkey_fails() {
    let (env, id) = setup(&Passkey::new(3));
    let payload = [9u8; 32];
    assert!(!check(&env, &id, payload, Passkey::new(4).assert(&env, &payload, 0x05, None)));
}

#[test]
fn challenge_must_match_payload() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    // valid signature over client data that names a different challenge
    let sig = pk.assert(&env, &payload, 0x05, Some(URL_SAFE_NO_PAD.encode([8u8; 32])));
    assert!(!check(&env, &id, payload, sig));
}

#[test]
fn user_presence_required() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    assert!(!check(&env, &id, payload, pk.assert(&env, &payload, 0x04, None)));
}

#[test]
fn tampered_client_data_fails() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    let mut sig = pk.assert(&env, &payload, 0x05, None);
    let mut raw: StdVec<u8> = sig.client_data_json.iter().collect();
    let last = raw.len() - 2;
    raw[last] = b' ';
    sig.client_data_json = Bytes::from_slice(&env, &raw);
    assert!(!check(&env, &id, payload, sig));
}

// ---------- attack: presence without verification ----------
// An assertion with only "user present" (a tap, no Face ID / PIN) must not pass.
#[test]
fn attack_no_user_verification_rejected() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    assert!(!check(&env, &id, payload, pk.assert(&env, &payload, 0x01, None)));
}

// ---------- attack: wallet used for something other than a vault spend ----------
#[test]
fn attack_wallet_signs_other_calls_rejected() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    let ctx = vec![&env, Context::Contract(ContractContext {
        contract: Address::generate(&env),
        fn_name: Symbol::new(&env, "transfer"),
        args: vec![&env, 5i128.into_val(&env)],
    })];
    let ok = env.try_invoke_contract_check_auth::<WalletError>(
        &id, &BytesN::from_array(&env, &payload), pk.assert(&env, &payload, 0x05, None).into_val(&env), &ctx).is_ok();
    assert!(!ok, "passkey wallet authorized a token transfer");
}

// ---------- attack: phishing site / lookalike domain ----------
#[test]
fn attack_assertion_for_other_site_rejected() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    let sig = pk.assert_full(&env, &payload, 0x05, None, "redoxwork-github.io.evil.example", "webauthn.get");
    assert!(!check(&env, &id, payload, sig));
}

// ---------- attack: registration signature passed off as a login ----------
#[test]
fn attack_create_type_rejected() {
    let pk = Passkey::new(3);
    let (env, id) = setup(&pk);
    let payload = [9u8; 32];
    let sig = pk.assert_full(&env, &payload, 0x05, None, "redoxwork.github.io", "webauthn.create");
    assert!(!check(&env, &id, payload, sig));
}
