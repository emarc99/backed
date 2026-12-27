use soroban_sdk::{testutils::Address as _, Address, Vec};

use super::common::{fund, order, setup};

#[test]
fn generated_contract_address_skips_trust() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    assert!(!crate::verify::is_classic_account(&trader));
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        51,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_fill(&40_000_000, &10_000_000);
    let ids = Vec::from_array(&setup.env, [51]);
    let (_sold, bought) = setup.backed.take_exact_in(
        &trader,
        &setup.xlm,
        &setup.usdc,
        &40_000_000,
        &10_000_000,
        &ids,
        &1_000,
    );
    assert_eq!(bought, 10_000_000);
}

#[test]
fn classic_account_check_accepts_a_g_address() {
    let setup = setup();
    let classic = Address::from_string(&soroban_sdk::String::from_str(
        &setup.env,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    ));
    assert!(crate::verify::is_classic_account(&classic));
}
