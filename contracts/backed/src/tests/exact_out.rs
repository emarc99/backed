use soroban_sdk::{testutils::Address as _, token, Address, Vec};

use super::common::{fund, order, setup};
use crate::TakeError;

#[test]
fn exact_out_restores_the_prior_allowance() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.xlm, &trader, 100_000_000, 5_000_000);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        8,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_fill(&40_000_000, &10_000_000);

    let ids = Vec::from_array(&setup.env, [8]);
    let (sold, bought) = setup.backed.pay_exact_out(
        &trader,
        &setup.xlm,
        &setup.usdc,
        &10_000_000,
        &50_000_000,
        &ids,
        &1_000,
    );
    assert_eq!(sold, 40_000_000);
    assert_eq!(bought, 10_000_000);
    let left = token::Client::new(&setup.env, &setup.xlm).allowance(&trader, &setup.backed.axis());
    assert_eq!(left, 5_000_000);
}

#[test]
fn exact_out_rejects_a_spend_above_max_in() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 5_000_000, 5_000_000);
    setup.axis.set_order(&order(
        9,
        maker,
        5_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    let ids = Vec::from_array(&setup.env, [9]);
    let err = setup
        .backed
        .try_pay_exact_out(
            &trader,
            &setup.xlm,
            &setup.usdc,
            &10_000_000,
            &50_000_000,
            &ids,
            &1_000,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::CannotFill.into());
}
