#![no_std]
//! Quantum-Safe Vault
//!
//! A vault with two keys:
//! - a daily key (any Stellar address) that can spend up to a daily limit, and
//! - a quantum key (ML-DSA-44, verified by Stellar's Protocol 30 host function)
//!   that is required for anything above the limit and for recovery.
//!
//! Quantum-key actions are signed over a message that binds the network, this
//! vault, the action, its arguments and a nonce, so a signature can be used
//! exactly once, on one vault, on one network.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    token, xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

/// ML-DSA-44 public key and signature sizes (FIPS 204).
pub const PQ_PK_LEN: u32 = 1312;
pub const PQ_SIG_LEN: u32 = 2420;

const DAY: u64 = 86_400;
const TTL_THRESHOLD: u32 = 17_280 * 7; // ~7 days of ledgers
const TTL_EXTEND: u32 = 17_280 * 30; // ~30 days

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    /// Amount must be greater than zero.
    BadAmount = 1,
    /// Daily-key spend would go over today's limit.
    OverDailyLimit = 2,
    /// Nonce does not match the vault's next nonce.
    BadNonce = 3,
    /// Limit must not be negative.
    BadLimit = 4,
}

#[contracttype]
#[derive(Clone)]
enum Key {
    DailyKey,
    PqKey,
    Token,
    Limit,
    Available,
    LastRefill,
    Nonce,
}

/// Snapshot of the vault for the web app.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInfo {
    pub daily_key: Address,
    pub token: Address,
    pub daily_limit: i128,
    /// What the everyday key can spend right now. Refills over 24 hours.
    pub available: i128,
    pub nonce: u64,
    pub balance: i128,
}

#[contractevent]
pub struct VaultOpened {
    pub daily_key: Address,
    pub daily_limit: i128,
}

#[contractevent]
pub struct Deposit {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contractevent]
pub struct Spend {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
pub struct QuantumWithdraw {
    #[topic]
    pub to: Address,
    pub amount: i128,
    pub nonce: u64,
}

#[contractevent]
pub struct DailyKeyChanged {
    pub daily_key: Address,
    pub nonce: u64,
}

#[contractevent]
pub struct LimitChanged {
    pub daily_limit: i128,
    pub nonce: u64,
}

#[contract]
pub struct QuantumVault;

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn get<V: soroban_sdk::TryFromVal<Env, Val>>(env: &Env, k: Key) -> V {
    env.storage().instance().get(&k).unwrap()
}

fn token_client(env: &Env) -> token::Client<'_> {
    token::Client::new(env, &get::<Address>(env, Key::Token))
}

/// The everyday allowance is a bucket that refills continuously: an empty
/// bucket refills fully over 24 hours. Unlike a counter that resets at
/// midnight, it never lets anyone spend twice the limit in a short time.
fn available_now(env: &Env) -> (i128, u64) {
    let now = env.ledger().timestamp();
    let limit: i128 = get(env, Key::Limit);
    let avail: i128 = get(env, Key::Available);
    let last: u64 = get(env, Key::LastRefill);
    let elapsed = now.saturating_sub(last).min(DAY) as i128;
    let refill = limit.checked_mul(elapsed).unwrap() / DAY as i128;
    let total = avail.checked_add(refill).unwrap();
    (if total > limit { limit } else { total }, now)
}

/// Builds the exact bytes the quantum key must sign:
/// XDR of the vec [ "QSV1", network_id, vault, action, args, nonce ].
fn pq_message(env: &Env, action: Symbol, args: Vec<Val>, nonce: u64) -> Bytes {
    let mut v: Vec<Val> = Vec::new(env);
    v.push_back(Symbol::new(env, "QSV1").into_val(env));
    v.push_back(env.ledger().network_id().into_val(env));
    v.push_back(env.current_contract_address().into_val(env));
    v.push_back(action.into_val(env));
    v.push_back(args.into_val(env));
    v.push_back(nonce.into_val(env));
    v.to_xdr(env)
}

/// Checks the nonce, verifies the ML-DSA signature (panics if invalid) and
/// consumes the nonce.
fn require_pq(env: &Env, action: &str, args: Vec<Val>, nonce: u64, sig: &BytesN<2420>) {
    let expected: u64 = get(env, Key::Nonce);
    if nonce != expected {
        panic_with_error!(env, VaultError::BadNonce);
    }
    let msg = pq_message(env, Symbol::new(env, action), args, nonce);
    let pk: BytesN<1312> = get(env, Key::PqKey);
    env.crypto().ml_dsa_44_verify(&pk, &msg, sig, &Bytes::new(env));
    env.storage().instance().set(&Key::Nonce, &(nonce + 1));
}

#[contractimpl]
impl QuantumVault {
    pub fn __constructor(
        env: Env,
        daily_key: Address,
        pq_key: BytesN<1312>,
        token: Address,
        daily_limit: i128,
    ) {
        if daily_limit < 0 {
            panic_with_error!(&env, VaultError::BadLimit);
        }
        let s = env.storage().instance();
        s.set(&Key::DailyKey, &daily_key);
        s.set(&Key::PqKey, &pq_key);
        s.set(&Key::Token, &token);
        s.set(&Key::Limit, &daily_limit);
        s.set(&Key::Available, &daily_limit);
        s.set(&Key::LastRefill, &env.ledger().timestamp());
        s.set(&Key::Nonce, &0u64);
        VaultOpened { daily_key, daily_limit }.publish(&env);
        bump(&env);
    }

    /// Anyone can deposit into the vault.
    pub fn deposit(env: Env, from: Address, amount: i128) {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, VaultError::BadAmount);
        }
        token_client(&env).transfer(&from, &env.current_contract_address(), &amount);
        Deposit { from, amount }.publish(&env);
        bump(&env);
    }

    /// Daily-key spend, capped by the daily limit.
    pub fn spend(env: Env, to: Address, amount: i128) {
        let daily: Address = get(&env, Key::DailyKey);
        daily.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, VaultError::BadAmount);
        }
        let (avail, now) = available_now(&env);
        if amount > avail {
            panic_with_error!(&env, VaultError::OverDailyLimit);
        }
        let s = env.storage().instance();
        s.set(&Key::Available, &(avail - amount));
        s.set(&Key::LastRefill, &now);
        token_client(&env).transfer(&env.current_contract_address(), &to, &amount);
        Spend { to, amount }.publish(&env);
        bump(&env);
    }

    /// Quantum-key withdrawal of any amount. Anyone may submit it (e.g. a fee
    /// payer); only the ML-DSA signature authorizes it.
    pub fn pq_withdraw(env: Env, to: Address, amount: i128, nonce: u64, sig: BytesN<2420>) {
        if amount <= 0 {
            panic_with_error!(&env, VaultError::BadAmount);
        }
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(to.into_val(&env));
        args.push_back(amount.into_val(&env));
        require_pq(&env, "withdraw", args, nonce, &sig);
        token_client(&env).transfer(&env.current_contract_address(), &to, &amount);
        QuantumWithdraw { to, amount, nonce }.publish(&env);
        bump(&env);
    }

    /// Recovery: replace the daily key (e.g. after it was stolen).
    pub fn pq_set_daily_key(env: Env, daily_key: Address, nonce: u64, sig: BytesN<2420>) {
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(daily_key.into_val(&env));
        require_pq(&env, "set_daily_key", args, nonce, &sig);
        env.storage().instance().set(&Key::DailyKey, &daily_key);
        DailyKeyChanged { daily_key, nonce }.publish(&env);
        bump(&env);
    }

    /// Change the daily limit (0 freezes the daily key entirely).
    pub fn pq_set_limit(env: Env, daily_limit: i128, nonce: u64, sig: BytesN<2420>) {
        if daily_limit < 0 {
            panic_with_error!(&env, VaultError::BadLimit);
        }
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(daily_limit.into_val(&env));
        require_pq(&env, "set_limit", args, nonce, &sig);
        // Lowering never adds headroom; raising adds only the difference.
        let (avail, now) = available_now(&env);
        let old: i128 = get(&env, Key::Limit);
        let new_avail = if daily_limit <= old {
            if avail < daily_limit { avail } else { daily_limit }
        } else {
            avail + (daily_limit - old)
        };
        let s = env.storage().instance();
        s.set(&Key::Limit, &daily_limit);
        s.set(&Key::Available, &new_avail);
        s.set(&Key::LastRefill, &now);
        LimitChanged { daily_limit, nonce }.publish(&env);
        bump(&env);
    }

    /// The bytes the quantum key must sign for `action` with `args` at `nonce`.
    /// Lets clients check their own message encoding against the contract.
    pub fn pq_payload(env: Env, action: Symbol, args: Vec<Val>, nonce: u64) -> Bytes {
        pq_message(&env, action, args, nonce)
    }

    pub fn info(env: Env) -> VaultInfo {
        let daily_limit: i128 = get(&env, Key::Limit);
        let (available, _) = available_now(&env);
        VaultInfo {
            daily_key: get(&env, Key::DailyKey),
            token: get(&env, Key::Token),
            daily_limit,
            available,
            nonce: get(&env, Key::Nonce),
            balance: token_client(&env).balance(&env.current_contract_address()),
        }
    }

    pub fn pq_key(env: Env) -> BytesN<1312> {
        get(&env, Key::PqKey)
    }
}

#[cfg(test)]
mod test;
