extern crate std;
use super::*;
use ml_dsa::{
    signature::{Keypair, Signer},
    MlDsa44, SigningKey,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, Symbol,
};

const LIMIT: i128 = 100;

struct T<'a> {
    env: Env,
    vault: QuantumVaultClient<'a>,
    token: TokenClient<'a>,
    daily: Address,
    pq: SigningKey<MlDsa44>,
}

fn setup<'a>() -> T<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_800_000_000);

    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = TokenClient::new(&env, &sac.address());
    let daily = Address::generate(&env);
    let pq = SigningKey::<MlDsa44>::from_seed(&[42u8; 32].into());
    let pk = BytesN::<1312>::from_array(
        &env,
        &pq.verifying_key().encode().as_slice().try_into().unwrap(),
    );
    let id = env.register(QuantumVault, (daily.clone(), pk, sac.address(), LIMIT));
    let vault = QuantumVaultClient::new(&env, &id);

    let user = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&user, &10_000);
    vault.deposit(&user, &5_000);
    T { env, vault, token, daily, pq }
}

impl<'a> T<'a> {
    fn sign_with(&self, key: &SigningKey<MlDsa44>, action: &str, args: soroban_sdk::Vec<Val>, nonce: u64) -> BytesN<2420> {
        let msg = self.vault.pq_payload(&Symbol::new(&self.env, action), &args, &nonce);
        let raw: std::vec::Vec<u8> = msg.iter().collect();
        let sig = key.sign(&raw).encode();
        BytesN::<2420>::from_array(&self.env, &sig.as_slice().try_into().unwrap())
    }
    fn sign(&self, action: &str, args: soroban_sdk::Vec<Val>, nonce: u64) -> BytesN<2420> {
        self.sign_with(&self.pq, action, args, nonce)
    }
    fn withdraw_args(&self, to: &Address, amount: i128) -> soroban_sdk::Vec<Val> {
        vec![&self.env, to.into_val(&self.env), amount.into_val(&self.env)]
    }
}

#[track_caller]
fn assert_code<T: core::fmt::Debug>(r: Result<T, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>, e: VaultError) {
    match r {
        Err(Ok(got)) => assert_eq!(got, soroban_sdk::Error::from_contract_error(e as u32)),
        other => panic!("expected {e:?}, got {other:?}"),
    }
}

#[test]
fn deposit_and_info() {
    let t = setup();
    let i = t.vault.info();
    assert_eq!(i.balance, 5_000);
    assert_eq!(i.daily_limit, LIMIT);
    assert_eq!(i.available, LIMIT);
    assert_eq!(i.nonce, 0);
    assert_eq!(i.daily_key, t.daily);
}

#[test]
fn daily_key_spends_within_limit() {
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &60);
    t.vault.spend(&to, &40);
    assert_eq!(t.token.balance(&to), 100);
    assert_eq!(t.vault.info().available, 0);
}

#[test]
fn daily_key_blocked_over_limit() {
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &60);
    assert_code(t.vault.try_spend(&to, &41), VaultError::OverDailyLimit);
    assert_code(t.vault.try_spend(&to, &5_000), VaultError::OverDailyLimit);
    assert_eq!(t.token.balance(&to), 60);
}

#[test]
fn allowance_refills_gradually() {
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &100);
    t.env.ledger().with_mut(|l| l.timestamp += 43_200); // 12 hours: half refilled
    assert_eq!(t.vault.info().available, 50);
    assert!(t.vault.try_spend(&to, &51).is_err());
    t.vault.spend(&to, &50);
}

#[test]
fn limit_resets_next_day() {
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &100);
    t.env.ledger().with_mut(|l| l.timestamp += 86_400);
    assert_eq!(t.vault.info().available, LIMIT);
    t.vault.spend(&to, &100);
    assert_eq!(t.token.balance(&to), 200);
}

#[test]
fn spend_needs_daily_key_auth() {
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &10);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.daily);
}

#[test]
fn quantum_key_withdraws_big_amount() {
    let t = setup();
    let to = Address::generate(&t.env);
    let sig = t.sign("withdraw", t.withdraw_args(&to, 4_000), 0);
    t.vault.pq_withdraw(&to, &4_000, &0, &sig);
    assert_eq!(t.token.balance(&to), 4_000);
    assert_eq!(t.vault.info().nonce, 1);
    // no Stellar auth was needed: the ML-DSA signature is the authorization
    assert_eq!(t.env.auths().len(), 0);
}

#[test]
fn replayed_signature_rejected() {
    let t = setup();
    let to = Address::generate(&t.env);
    let sig = t.sign("withdraw", t.withdraw_args(&to, 1_000), 0);
    t.vault.pq_withdraw(&to, &1_000, &0, &sig);
    assert_code(t.vault.try_pq_withdraw(&to, &1_000, &0, &sig), VaultError::BadNonce);
    // same sig with the next nonce fails verification (message differs)
    assert!(t.vault.try_pq_withdraw(&to, &1_000, &1, &sig).is_err());
    assert_eq!(t.token.balance(&to), 1_000);
}

#[test]
fn tampered_amount_or_recipient_rejected() {
    let t = setup();
    let to = Address::generate(&t.env);
    let thief = Address::generate(&t.env);
    let sig = t.sign("withdraw", t.withdraw_args(&to, 100), 0);
    assert!(t.vault.try_pq_withdraw(&to, &4_000, &0, &sig).is_err());
    assert!(t.vault.try_pq_withdraw(&thief, &100, &0, &sig).is_err());
    assert_eq!(t.vault.info().nonce, 0);
}

#[test]
fn wrong_quantum_key_rejected() {
    let t = setup();
    let to = Address::generate(&t.env);
    let attacker = SigningKey::<MlDsa44>::from_seed(&[1u8; 32].into());
    let sig = t.sign_with(&attacker, "withdraw", t.withdraw_args(&to, 100), 0);
    assert!(t.vault.try_pq_withdraw(&to, &100, &0, &sig).is_err());
}

#[test]
fn signature_for_one_action_cannot_be_used_for_another() {
    let t = setup();
    let new_key = Address::generate(&t.env);
    // signed as a withdraw of 0-shaped args, submitted as set_daily_key
    let sig = t.sign("withdraw", vec![&t.env, new_key.into_val(&t.env)], 0);
    assert!(t.vault.try_pq_set_daily_key(&new_key, &0, &sig).is_err());
}

#[test]
fn signature_bound_to_one_vault() {
    let t = setup();
    // second vault with the same quantum key
    let pk = t.vault.pq_key();
    let other_id = t.env.register(
        QuantumVault,
        (t.daily.clone(), pk, t.vault.info().token, LIMIT),
    );
    let other = QuantumVaultClient::new(&t.env, &other_id);
    let to = Address::generate(&t.env);
    let sig = t.sign("withdraw", t.withdraw_args(&to, 10), 0);
    assert!(other.try_pq_withdraw(&to, &10, &0, &sig).is_err());
}

#[test]
fn stolen_daily_key_then_recovery() {
    let t = setup();
    let thief = Address::generate(&t.env);
    // thief drains what the daily key allows, then hits the wall
    t.vault.spend(&thief, &100);
    assert_code(t.vault.try_spend(&thief, &4_900), VaultError::OverDailyLimit);
    assert_eq!(t.token.balance(&thief), 100);

    // owner freezes the daily key with the quantum key, then rotates it
    let sig = t.sign("set_limit", vec![&t.env, 0i128.into_val(&t.env)], 0);
    t.vault.pq_set_limit(&0, &0, &sig);
    t.env.ledger().with_mut(|l| l.timestamp += 86_400);
    assert_code(t.vault.try_spend(&thief, &1), VaultError::OverDailyLimit);

    let new_daily = Address::generate(&t.env);
    let sig = t.sign("set_daily_key", vec![&t.env, new_daily.into_val(&t.env)], 1);
    t.vault.pq_set_daily_key(&new_daily, &1, &sig);
    let sig = t.sign("set_limit", vec![&t.env, LIMIT.into_val(&t.env)], 2);
    t.vault.pq_set_limit(&LIMIT, &2, &sig);

    let i = t.vault.info();
    assert_eq!(i.daily_key, new_daily);
    assert_eq!(i.daily_limit, LIMIT);
    assert_eq!(i.balance, 4_900);
}

#[test]
fn bad_inputs_rejected() {
    let t = setup();
    let to = Address::generate(&t.env);
    assert_code(t.vault.try_spend(&to, &0), VaultError::BadAmount);
    assert_code(t.vault.try_spend(&to, &-5), VaultError::BadAmount);
    let sig = t.sign("set_limit", vec![&t.env, (-1i128).into_val(&t.env)], 0);
    assert_code(t.vault.try_pq_set_limit(&-1, &0, &sig), VaultError::BadLimit);
}

#[test]
fn payload_layout_is_stable() {
    // The web app builds this message itself; this pins the layout so a
    // contract change that would break client signing fails a test.
    let t = setup();
    let to = Address::generate(&t.env);
    let msg: Bytes = t.vault.pq_payload(&Symbol::new(&t.env, "withdraw"), &t.withdraw_args(&to, 7), &3);
    let expected = {
        let v: soroban_sdk::Vec<Val> = vec![
            &t.env,
            Symbol::new(&t.env, "QSV1").into_val(&t.env),
            t.env.ledger().network_id().into_val(&t.env),
            t.vault.address.into_val(&t.env),
            Symbol::new(&t.env, "withdraw").into_val(&t.env),
            t.withdraw_args(&to, 7).into_val(&t.env),
            3u64.into_val(&t.env),
        ];
        v.to_xdr(&t.env)
    };
    assert_eq!(msg, expected);
}

#[test]
fn events_for_activity_history() {
    use soroban_sdk::testutils::Events as _;
    let t = setup();
    let to = Address::generate(&t.env);
    t.vault.spend(&to, &10);
    let ours: std::vec::Vec<std::string::String> = t.env.events().all().events().iter()
        .filter(|e| e.contract_id.as_ref().map(|c| soroban_sdk::Address::from_str(&t.env, &stellar_strkey::Contract(c.0 .0).to_string()) == t.vault.address).unwrap_or(false))
        .map(|e| std::format!("{:?}", e))
        .collect();
    assert_eq!(ours.len(), 1);
    assert!(ours[0].contains("StringM(spend)"));
}

// ---------- attack: midnight burst ----------
// A thief with the everyday key spends the full allowance just before 00:00 UTC
// and again just after, taking twice the daily limit within two minutes.
#[test]
fn attack_midnight_burst_is_capped() {
    let t = setup();
    let thief = Address::generate(&t.env);
    // 23:59:00 UTC
    t.env.ledger().with_mut(|l| l.timestamp = (l.timestamp / 86_400 + 1) * 86_400 - 60);
    t.vault.spend(&thief, &LIMIT);
    // 00:00:30 UTC, ninety seconds later
    t.env.ledger().with_mut(|l| l.timestamp += 90);
    let second = t.vault.try_spend(&thief, &LIMIT);
    assert!(second.is_err(), "thief took {} in 90 seconds", 2 * LIMIT);
    assert_eq!(t.token.balance(&thief), LIMIT);
}
