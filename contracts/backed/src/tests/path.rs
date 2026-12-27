use soroban_sdk::{testutils::Address as _, Address, Vec};

use super::common::{fund, order, setup};
use crate::{InspectionResult, TakeError, TradeDirection, TradeStep};

#[test]
fn multihop_shared_allowance_refuses_the_second_hop() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 20_000_000, 10_000_000);
    fund(&setup, &setup.eurc, &maker, 20_000_000, 20_000_000);
    setup.axis.set_order(&order(
        31,
        maker.clone(),
        10_000_000,
        1_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_order(&order(
        32,
        maker,
        10_000_000,
        1_000_000_000_000_000_000,
        setup.eurc.clone(),
        setup.usdc.clone(),
    ));

    let hop1 = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [31]),
    };
    let hop2 = TradeStep {
        asset: setup.eurc.clone(),
        orders: Vec::from_array(&setup.env, [32]),
    };
    let path = Vec::from_array(&setup.env, [hop1, hop2]);
    let result = setup.backed.inspect_path(
        &TradeDirection::Sell,
        &setup.xlm,
        &10_000_000,
        &1,
        &path,
    );
    match result {
        InspectionResult::Ok(_, bought) => assert!(bought > 0),
        InspectionResult::Refused(_, _, _, _) => panic!("funded two-hop path refused"),
    }

    setup.axis.set_order(&order(
        33,
        setup.axis.order(&31).unwrap().owner,
        10_000_000,
        1_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.eurc.clone(),
    ));
    let back = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [33]),
    };
    let first = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [31]),
    };
    let eurc_hop = TradeStep {
        asset: setup.eurc.clone(),
        orders: Vec::from_array(&setup.env, [32]),
    };
    let path2 = Vec::from_array(&setup.env, [first, eurc_hop, back]);
    let refused = setup.backed.inspect_path(
        &TradeDirection::Sell,
        &setup.xlm,
        &10_000_000,
        &1,
        &path2,
    );
    assert_eq!(
        refused,
        InspectionResult::Refused(2, 0, 33, TakeError::Unbacked as u32)
    );
    let _ = trader;
}

#[test]
fn inspect_names_the_unbacked_second_order() {
    let setup = setup();
    let healthy = Address::generate(&setup.env);
    let poisoned = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &healthy, 10_000_000, 10_000_000);
    fund(&setup, &setup.usdc, &poisoned, 10_000_000, 0);
    setup.axis.set_order(&order(
        41,
        healthy,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_order(&order(
        42,
        poisoned,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [41, 42]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let result = setup.backed.inspect_path(
        &TradeDirection::Sell,
        &setup.xlm,
        &80_000_000,
        &1,
        &path,
    );
    assert_eq!(
        result,
        InspectionResult::Refused(0, 1, 42, TakeError::Unbacked as u32)
    );
}

#[test]
fn inspect_refuses_a_duplicate_order() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 20_000_000, 20_000_000);
    setup.axis.set_order(&order(
        41,
        maker,
        20_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [41, 41]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let result = setup.backed.inspect_path(
        &TradeDirection::Sell,
        &setup.xlm,
        &40_000_000,
        &1,
        &path,
    );
    assert_eq!(
        result,
        InspectionResult::Refused(0, 0, 41, TakeError::DuplicateOrder as u32)
    );
}

#[test]
fn swap_path_sell_passes_selling_then_buying_amounts() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    fund(&setup, &setup.xlm, &trader, 50_000_000, 0);
    setup.axis.set_order(&order(
        61,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.expect_swap(&40_000_000, &10_000_000);
    setup.axis.set_fill(&40_000_000, &10_000_000);
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [61]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let (sold, bought) = setup.backed.swap_path(
        &TradeDirection::Sell,
        &trader,
        &setup.xlm,
        &40_000_000,
        &10_000_000,
        &path,
        &1_000,
    );
    assert_eq!(sold, 40_000_000);
    assert_eq!(bought, 10_000_000);
}

#[test]
fn swap_path_buy_passes_max_in_then_exact_out() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    fund(&setup, &setup.xlm, &trader, 50_000_000, 0);
    setup.axis.set_order(&order(
        62,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    // Buy ABI: selling_amount is max_in, buying_amount is exact_out.
    setup.axis.expect_swap(&50_000_000, &10_000_000);
    setup.axis.set_fill(&40_000_000, &10_000_000);
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [62]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let (sold, bought) = setup.backed.swap_path(
        &TradeDirection::Buy,
        &trader,
        &setup.xlm,
        &10_000_000,
        &50_000_000,
        &path,
        &1_000,
    );
    assert_eq!(sold, 40_000_000);
    assert_eq!(bought, 10_000_000);
}

#[test]
fn swap_path_buy_rejects_a_fill_outside_the_limits() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    fund(&setup, &setup.xlm, &trader, 80_000_000, 0);
    setup.axis.set_order(&order(
        63,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    setup.axis.set_fill(&60_000_000, &10_000_000);
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [63]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let err = setup
        .backed
        .try_swap_path(
            &TradeDirection::Buy,
            &trader,
            &setup.xlm,
            &10_000_000,
            &50_000_000,
            &path,
            &1_000,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::BelowMinimum.into());
}

#[test]
fn inspect_buy_reports_the_walked_spend() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        61,
        maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    let step = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [61]),
    };
    let path = Vec::from_array(&setup.env, [step]);
    let result = setup.backed.inspect_path(
        &TradeDirection::Buy,
        &setup.xlm,
        &10_000_000,
        &50_000_000,
        &path,
    );
    assert_eq!(result, InspectionResult::Ok(40_000_000, 10_000_000));
}

#[test]
fn two_hop_buy_walks_backward_at_non_unit_prices() {
    let setup = setup();
    let usdc_maker = Address::generate(&setup.env);
    let eurc_maker = Address::generate(&setup.env);
    // Hop 0: maker sells USDC for XLM at 4 XLM per USDC.
    fund(&setup, &setup.usdc, &usdc_maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        71,
        usdc_maker,
        10_000_000,
        4_000_000_000_000_000_000,
        setup.usdc.clone(),
        setup.xlm.clone(),
    ));
    // Hop 1: maker sells EURC for USDC at 2 USDC per EURC.
    fund(&setup, &setup.eurc, &eurc_maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(
        72,
        eurc_maker,
        10_000_000,
        2_000_000_000_000_000_000,
        setup.eurc.clone(),
        setup.usdc.clone(),
    ));

    let hop0 = TradeStep {
        asset: setup.usdc.clone(),
        orders: Vec::from_array(&setup.env, [71]),
    };
    let hop1 = TradeStep {
        asset: setup.eurc.clone(),
        orders: Vec::from_array(&setup.env, [72]),
    };
    let path = Vec::from_array(&setup.env, [hop0, hop1]);
    // Exact out 5 EURC. Hop 1 costs 10 USDC. Hop 0 costs 40 XLM.
    // A forward walk that treats max_in as the first hop's exact out cannot buy 50 USDC.
    let result = setup.backed.inspect_path(
        &TradeDirection::Buy,
        &setup.xlm,
        &5_000_000,
        &50_000_000,
        &path,
    );
    assert_eq!(result, InspectionResult::Ok(40_000_000, 5_000_000));
}
