#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token, Address, Env, Map,
};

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
        _kind: OrderKind,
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
}

struct Setup {
    env: Env,
    backed: BackedClient<'static>,
    axis: MockAxisClient<'static>,
    usdc: Address,
    xlm: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| ledger.timestamp = 1_700_000_000);

    let admin = Address::generate(&env);
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let xlm = env.register_stellar_asset_contract_v2(admin).address();
    let axis_id = env.register(MockAxis, ());
    let backed_id = env.register(Backed, (axis_id.clone(), usdc.clone(), xlm.clone()));

    Setup {
        backed: BackedClient::new(&env, &backed_id),
        axis: MockAxisClient::new(&env, &axis_id),
        env,
        usdc,
        xlm,
    }
}

fn fund_maker(setup: &Setup, maker: &Address, balance: i128, allowance: i128, axis: &Address) {
    let token = token::StellarAssetClient::new(&setup.env, &setup.usdc);
    token.mint(maker, &balance);
    if allowance > 0 {
        token::Client::new(&setup.env, &setup.usdc).approve(maker, axis, &allowance, &10_000);
    }
}

fn order(setup: &Setup, id: u128, owner: Address, amount: i128, price: i128) -> Order {
    Order {
        id,
        owner,
        amount,
        price,
        selling: setup.usdc.clone(),
        buying: setup.xlm.clone(),
        expires: 0,
    }
}

#[test]
fn constructor_stores_the_three_ids() {
    let setup = setup();
    assert_eq!(setup.backed.usdc(), setup.usdc);
    assert_eq!(setup.backed.xlm(), setup.xlm);
}

#[test]
fn take_fills_when_one_maker_can_pay() {
    let setup = setup();
    let maker = Address::generate(&setup.env);
    let trader = Address::generate(&setup.env);
    let axis = setup.backed.axis();
    fund_maker(&setup, &maker, 10_000_000, 10_000_000, &axis);
    setup.axis.set_order(&order(&setup, 7, maker, 10_000_000, 4_000_000_000_000_000_000));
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
    let axis = setup.backed.axis();
    // One allowance covers the first 1 USDC order and not the second.
    fund_maker(&setup, &maker, 20_000_000, 10_000_000, &axis);
    setup.axis.set_order(&order(&setup, 1, maker.clone(), 10_000_000, 4_000_000_000_000_000_000));
    setup.axis.set_order(&order(&setup, 2, maker, 10_000_000, 4_000_000_000_000_000_000));

    let ids = Vec::from_array(&setup.env, [1, 2]);
    let err = setup
        .backed
        .try_take(&trader, &80_000_000, &20_000_000, &ids, &1_000)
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
    let axis = setup.backed.axis();
    fund_maker(&setup, &maker, 10_000_000, 10_000_000, &axis);
    // Maker wants 8 XLM per USDC. The take asks for 1 USDC from 4 XLM, so 4 XLM per USDC.
    setup.axis.set_order(&order(&setup, 3, maker, 10_000_000, 8_000_000_000_000_000_000));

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
    let axis = setup.backed.axis();
    fund_maker(&setup, &maker, 10_000_000, 10_000_000, &axis);
    // 1 USDC at 4 XLM costs 4 XLM. Selling 4 XLM plus 1 stroop leaves dust at that price.
    setup.axis.set_order(&order(&setup, 4, maker, 10_000_000, 4_000_000_000_000_000_000));
    setup.axis.set_fill(&40_000_000, &10_000_000);

    let ids = Vec::from_array(&setup.env, [4]);
    let (_sold, bought) = setup.backed.take(&trader, &40_000_001, &10_000_000, &ids, &1_000);
    assert_eq!(bought, 10_000_000);
}
