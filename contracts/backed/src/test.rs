#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Env};

#[test]
fn constructor_stores_the_three_ids() {
    let env = Env::default();
    let axis = Address::generate(&env);
    let usdc = Address::generate(&env);
    let xlm = Address::generate(&env);
    let id = env.register(Backed, (axis.clone(), usdc.clone(), xlm.clone()));
    let client = BackedClient::new(&env, &id);

    assert_eq!(client.axis(), axis);
    assert_eq!(client.usdc(), usdc);
    assert_eq!(client.xlm(), xlm);
}
