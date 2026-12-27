use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token, Address, Env, Map, Vec,
};

use crate::{Backed, BackedClient, Order, TradeDirection, TradeStep};

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Orders,
    Bought,
    Sold,
    ExpectSwap,
    SwapSelling,
    SwapBuying,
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

    pub fn expect_swap(env: Env, selling_amount: i128, buying_amount: i128) {
        env.storage().persistent().set(&MockKey::ExpectSwap, &true);
        env.storage()
            .persistent()
            .set(&MockKey::SwapSelling, &selling_amount);
        env.storage()
            .persistent()
            .set(&MockKey::SwapBuying, &buying_amount);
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
        selling_amount: i128,
        buying_amount: i128,
        _path: Vec<TradeStep>,
        _approve: Option<()>,
    ) -> (i128, i128) {
        let expect = env
            .storage()
            .persistent()
            .get(&MockKey::ExpectSwap)
            .unwrap_or(false);
        if expect {
            let want_sell: i128 = env.storage().persistent().get(&MockKey::SwapSelling).unwrap();
            let want_buy: i128 = env.storage().persistent().get(&MockKey::SwapBuying).unwrap();
            assert_eq!(selling_amount, want_sell);
            assert_eq!(buying_amount, want_buy);
        }
        let sold = env.storage().persistent().get(&MockKey::Sold).unwrap_or(0);
        let bought = env.storage().persistent().get(&MockKey::Bought).unwrap_or(0);
        (sold, bought)
    }
}

pub struct Setup {
    pub env: Env,
    pub backed: BackedClient<'static>,
    pub axis: MockAxisClient<'static>,
    pub usdc: Address,
    pub xlm: Address,
    pub eurc: Address,
}

pub fn setup() -> Setup {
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

pub fn fund(setup: &Setup, token_id: &Address, maker: &Address, balance: i128, allowance: i128) {
    let token = token::StellarAssetClient::new(&setup.env, token_id);
    token.mint(maker, &balance);
    if allowance > 0 {
        token::Client::new(&setup.env, token_id).approve(
            maker,
            &setup.backed.axis(),
            &allowance,
            &10_000,
        );
    }
}

pub fn order(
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
