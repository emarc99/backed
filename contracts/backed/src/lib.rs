#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Axis,
    Usdc,
    Xlm,
}

#[contract]
pub struct Backed;

#[contractimpl]
impl Backed {
    /// Store the AXIS contract and the USDC and XLM Stellar Asset Contracts.
    /// These ids are fixed at deploy. The live AXIS id comes from the testnet API.
    pub fn __constructor(env: Env, axis: Address, usdc: Address, xlm: Address) {
        env.storage().instance().set(&DataKey::Axis, &axis);
        env.storage().instance().set(&DataKey::Usdc, &usdc);
        env.storage().instance().set(&DataKey::Xlm, &xlm);
    }

    pub fn axis(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Axis).unwrap()
    }

    pub fn usdc(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Usdc).unwrap()
    }

    pub fn xlm(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Xlm).unwrap()
    }
}

mod test;
