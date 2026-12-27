use soroban_sdk::{testutils::Address as _, Address, Vec};

use super::common::{fund, order, setup};
use crate::TakeError;

#[test]
fn constructor_stores_axis_and_xlm() {
    let setup = setup();
    assert_eq!(setup.backed.native_xlm(), setup.xlm);
}

#[test]
fn take_fills_when_one_maker_can_pay() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        7,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_fill(&40_000_000, &10_000_000);

    let ids = Vec::from_array(&setup.env, [7]);
    let (sold, bought) = setup.backed.take(&trader, &40_000_000, &10_000_000, &ids, &1_000);
    assert_eq!(sold, 40_000_000);
    assert_eq!(bought, 10_000_000);
}

#[test]
fn take_refuses_a_first_order_that_does_not_buy_native_xlm() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.xlm, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        70,
        maker,
        10_000_000,
        250_000_000_000_000_000,
        setup.xlm.clone(),
        setup.usdc.clone(),
    ));
    let ids = Vec::from_array(&setup.env, [70]);
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::WrongPair.into());
}

#[test]
fn take_refuses_a_duplicate_order() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 20_000_000, 20_000_000);
    setup.axis.set_order(&order(
        7,
        maker,
        20_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    let ids = Vec::from_array(&setup.env, [7, 7]);
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::DuplicateOrder.into());
}

#[test]
fn shared_allowance_refuses_the_second_order() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 20_000_000, 10_000_000);
    setup.axis.set_order(&order(
        1,
        maker.clone(),
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_order(&order(
        2,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));

    let ids = Vec::from_array(&setup.env, [1, 2]);
    let err = setup
        .backed
        .try_take(&trader, &80_000_000, &20_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::Unbacked.into());
}

#[test]
fn second_order_unbacked_names_order_two() {
    let setup = setup();
    let healthy = Address::generate(&setup.env);
    let poisoned = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &healthy, 10_000_000, 10_000_000);
    fund(&setup, &setup.usdc, &poisoned, 10_000_000, 0);
    setup.axis.set_order(&order(
        11,
        healthy,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_order(&order(
        22,
        poisoned,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));

    let ids = Vec::from_array(&setup.env, [11, 22]);
    let err = setup
        .backed
        .try_take_exact_in(
            &trader,
            &setup.xlm,
            &setup.usdc,
            &80_000_000,
            &20_000_000,
            &ids,
            &1_000,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::Unbacked.into());
}

#[test]
fn missing_order_is_refused() {
    let setup = setup();
    let trader = Address::generate(&setup.env);
    let ids = Vec::from_array(&setup.env, [99]);
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::OrderMissing.into());
}

#[test]
fn worse_price_is_refused() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        3,
        maker,
        10_000_000,
        8_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));

    let ids = Vec::from_array(&setup.env, [3]);
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::WorsePrice.into());
}

#[test]
fn more_than_twenty_orders_are_refused() {
    let setup = setup();
    let trader = Address::generate(&setup.env);
    let mut ids = Vec::new(&setup.env);
    for id in 1..=21 {
        ids.push_back(id);
    }
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::TooManyOrders.into());
}

#[test]
fn dust_leftover_still_counts_as_filled() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        4,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_fill(&40_000_000, &10_000_000);

    let ids = Vec::from_array(&setup.env, [4]);
    let (_sold, bought) = setup.backed.take(&trader, &40_000_001, &10_000_000, &ids, &1_000);
    assert_eq!(bought, 10_000_000);
}

#[test]
fn expired_order_is_refused() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    let mut expired = order(
        5,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    );
    expired.expires = 1_600_000_000;
    setup.axis.set_order(&expired);
    let ids = Vec::from_array(&setup.env, [5]);
    let err = setup
        .backed
        .try_take(&trader, &40_000_000, &10_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::OrderExpired.into());
}
