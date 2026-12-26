use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token, Address, Env, Map, Vec,
};

use crate::{Backed, BackedClient, InspectionResult, Order, TakeError, TradeDirection, TradeStep};

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Orders,
    Bought,
    Sold,
}

#[contract]
struct MockAxis;

#[contractimpl]
impl MockAxis {
    pub fn set_order(env: Env, order: Order) {
        let mut orders: Map<u128, Order> = env
            .storage()
            .persistent()
            .get(&MockKey::Orders)
            .unwrap_or(Map::new(&env));
        orders.set(order.id, order);
        env.storage().persistent().set(&MockKey::Orders, &orders);
    }

    pub fn set_fill(env: Env, sold: i128, bought: i128) {
        env.storage().persistent().set(&MockKey::Sold, &sold);
        env.storage().persistent().set(&MockKey::Bought, &bought);
    }

    pub fn order(env: Env, id: u128) -> Option<Order> {
        let orders: Map<u128, Order> = env
            .storage()
            .persistent()
            .get(&MockKey::Orders)
            .unwrap_or(Map::new(&env));
        orders.get(id)
    }

    pub fn trade(
        env: Env,
        _direction: TradeDirection,
        _kind: crate::OrderKind,
        _trader: Address,
        _amount: i128,
        _selling: Address,
        _buying: Address,
        _price: i128,
        _orders: Vec<u128>,
        _nonce: u64,
        _expires: u64,
        _approve: Option<()>,
    ) -> (i128, i128, Option<u128>) {
        let sold = env.storage().persistent().get(&MockKey::Sold).unwrap_or(0);
        let bought = env.storage().persistent().get(&MockKey::Bought).unwrap_or(0);
        (sold, bought, None)
    }

    pub fn swap(
        env: Env,
        _direction: TradeDirection,
        _trader: Address,
        _selling: Address,
        _selling_amount: i128,
        _buying_amount: i128,
        _path: Vec<TradeStep>,
        _approve: Option<()>,
    ) -> (i128, i128) {
        let sold = env.storage().persistent().get(&MockKey::Sold).unwrap_or(0);
        let bought = env.storage().persistent().get(&MockKey::Bought).unwrap_or(0);
        (sold, bought)
    }
}

struct Setup {
    env: Env,
    backed: BackedClient<'static>,
    axis: MockAxisClient<'static>,
    usdc: Address,
    xlm: Address,
    eurc: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| {
        ledger.timestamp = 1_700_000_000;
        ledger.sequence_number = 100;
    });

    let admin = Address::generate(&env);
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let eurc = env.register_stellar_asset_contract_v2(admin).address();
    let axis_id = env.register(MockAxis, ());
    let backed_id = env.register(Backed, (axis_id.clone(), xlm.clone()));

    Setup {
        backed: BackedClient::new(&env, &backed_id),
        axis: MockAxisClient::new(&env, &axis_id),
        env,
        usdc,
        xlm,
        eurc,
    }
}

fn fund(setup: &Setup, token_id: &Address, maker: &Address, balance: i128, allowance: i128) {
    let token = token::StellarAssetClient::new(&setup.env, token_id);
    token.mint(maker, &balance);
    if allowance > 0 {
        token::Client::new(&setup.env, token_id).approve(maker, &setup.backed.axis(), &allowance, &10_000);
    }
}

fn order(
    id: u128,
    owner: Address,
    amount: i128,
    price: i128,
    selling: Address,
    buying: Address,
) -> Order {
    Order {
        id,
        owner,
        amount,
        price,
        selling,
        buying,
        expires: 0,
    }
}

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
fn shared_allowance_refuses_the_second_order() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 20_000_000, 10_000_000);
    setup.axis.set_order(&order(1, maker.clone(), 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
    setup.axis.set_order(&order(2, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));

    let ids = Vec::from_array(&setup.env, [1, 2]);
    let err = setup
        .backed
        .try_take(&trader, &80_000_000, &20_000_000, &ids, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, TakeError::Unbacked.into());
    // events().all() drops events from a failed call. inspect_path names order 2 without trapping.
}

#[test]
fn second_order_unbacked_names_order_two() {
    let setup = setup();
    let healthy = Address::generate(&setup.env);
    let poisoned = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &healthy, 10_000_000, 10_000_000);
    fund(&setup, &setup.usdc, &poisoned, 10_000_000, 0);
    setup.axis.set_order(&order(11, healthy, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
    setup.axis.set_order(&order(22, poisoned, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));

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
    setup.axis.set_order(&order(3, maker, 10_000_000, 8_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));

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
    setup.axis.set_order(&order(4, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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
    let mut expired = order(5, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone());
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

#[test]
fn exact_out_restores_the_prior_allowance() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.xlm, &trader, 100_000_000, 5_000_000);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(8, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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
    setup.axis.set_order(&order(9, maker, 5_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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

#[test]
fn multihop_shared_allowance_refuses_the_second_hop() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    // Same maker sells USDC on hop 2. Allowance covers hop 1's USDC buy only if hop 1 spends a different token.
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
    // Hop 1 buys 10 USDC. Hop 2 needs 10 EURC, and that maker can pay. This path should pass.
    // Force the shared USDC allowance failure by listing the same USDC seller twice across hops
    // is not this path. The next assertion covers a repeated USDC claim.
    match result {
        InspectionResult::Ok(_, bought) => assert!(bought > 0),
        InspectionResult::Refused(_, _, _, _) => panic!("funded two-hop path refused"),
    }

    // The same maker sells USDC again on a later hop. The shared allowance covers one 10 USDC claim, not two.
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
    setup.axis.set_order(&order(41, healthy, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
    setup.axis.set_order(&order(42, poisoned, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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
fn generated_contract_address_skips_trust() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    assert!(!crate::verify::is_classic_account(&trader));
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    setup.axis.set_order(&order(51, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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
fn swap_path_returns_the_mock_fill() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    fund(&setup, &setup.usdc, &maker, 10_000_000, 10_000_000);
    fund(&setup, &setup.xlm, &trader, 50_000_000, 0);
    setup.axis.set_order(&order(61, maker, 10_000_000, 4_000_000_000_000_000_000, setup.usdc.clone(), setup.xlm.clone()));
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
fn classic_account_check_accepts_a_g_address() {
    let setup = setup();
    let classic = Address::from_string(&soroban_sdk::String::from_str(
        &setup.env,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    ));
    assert!(crate::verify::is_classic_account(&classic));
}
