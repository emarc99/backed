#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, log, token, Address, Env, IntoVal, Map,
    Symbol, Vec,
};

const PRECISION: i128 = 1_000_000_000_000_000_000;
const MAX_ORDERS: u32 = 20;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Axis,
    Usdc,
    Xlm,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub amount: i128,
    pub buying: Address,
    pub expires: u64,
    pub id: u128,
    pub owner: Address,
    pub price: i128,
    pub selling: Address,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TradeDirection {
    Sell = 1,
    Buy = 2,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OrderKind {
    Limit = 1,
    Fill = 2,
    FillOrKill = 3,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum TakeError {
    InvalidAmount = 1,
    EmptyOrders = 2,
    DuplicateOrder = 3,
    TooManyOrders = 4,
    OrderMissing = 5,
    WrongPair = 6,
    WorsePrice = 7,
    Unbacked = 8,
    CannotFill = 9,
    BelowMinimum = 10,
    RemainderLeft = 11,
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

    /// Sell `sell_xlm_amount` of XLM for at least `min_usdc`, or move nothing.
    /// A refusal names the order that could not pay or could not be used.
    pub fn take(
        env: Env,
        trader: Address,
        sell_xlm_amount: i128,
        min_usdc: i128,
        order_ids: Vec<u128>,
        live_until: u32,
    ) -> (i128, i128) {
        trader.require_auth();

        if sell_xlm_amount <= 0 || min_usdc <= 0 {
            env.panic_with_error(TakeError::InvalidAmount);
        }
        if order_ids.is_empty() {
            env.panic_with_error(TakeError::EmptyOrders);
        }
        if order_ids.len() > MAX_ORDERS {
            env.panic_with_error(TakeError::TooManyOrders);
        }
        reject_duplicates(&env, &order_ids);

        let axis = Self::axis(env.clone());
        let usdc = Self::usdc(env.clone());
        let xlm = Self::xlm(env.clone());

        // A missing USDC trustline is opened in this same signature. An existing one is a no-op.
        token::StellarAssetClient::new(&env, &usdc).trust(&trader);

        let limit = limit_price(sell_xlm_amount, min_usdc);
        let threshold = PRECISION
            .checked_mul(PRECISION)
            .unwrap()
            .checked_div(limit)
            .unwrap();

        let usdc_token = token::Client::new(&env, &usdc);
        let mut claimed: Map<Address, i128> = Map::new(&env);
        let mut left = sell_xlm_amount;
        let mut bought_total: i128 = 0;
        let mut highest_price: i128 = 0;

        for id in order_ids.iter() {
            let order = read_order(&env, &axis, id).unwrap_or_else(|| {
                refuse(&env, id, TakeError::OrderMissing);
            });
            if order.selling != usdc || order.buying != xlm {
                refuse(&env, id, TakeError::WrongPair);
            }
            if order.price > threshold {
                refuse(&env, id, TakeError::WorsePrice);
            }

            let (sold, bought) = fill_sell(left, order.amount, order.price);
            if bought == 0 || sold == 0 {
                refuse(&env, id, TakeError::CannotFill);
            }

            let already = claimed.get(order.owner.clone()).unwrap_or(0);
            let need = already.checked_add(bought).unwrap();
            let balance = usdc_token.balance(&order.owner);
            let allowance = usdc_token.allowance(&order.owner, &axis);
            if balance < need || allowance < need {
                refuse(&env, id, TakeError::Unbacked);
            }
            claimed.set(order.owner.clone(), need);

            left = left.checked_sub(sold).unwrap();
            bought_total = bought_total.checked_add(bought).unwrap();
            if order.price > highest_price {
                highest_price = order.price;
            }
            if left == 0 {
                break;
            }
        }

        if left > 0 && !is_dust(left, highest_price) {
            let last = order_ids.get(order_ids.len() - 1).unwrap();
            refuse(&env, last, TakeError::CannotFill);
        }
        if bought_total < min_usdc {
            env.panic_with_error(TakeError::BelowMinimum);
        }

        // AXIS pulls the sold XLM with transfer_from. live_until is fixed by the caller so the
        // signed authorization matches the approve call when the transaction lands.
        if live_until <= env.ledger().sequence() {
            env.panic_with_error(TakeError::InvalidAmount);
        }
        token::Client::new(&env, &xlm).approve(&trader, &axis, &sell_xlm_amount, &live_until);

        let traded: (i128, i128, Option<u128>) = env.invoke_contract(
            &axis,
            &Symbol::new(&env, "trade"),
            (
                TradeDirection::Sell,
                OrderKind::FillOrKill,
                trader,
                sell_xlm_amount,
                xlm,
                usdc,
                limit,
                order_ids,
                0_u64,
                0_u64,
                Option::<()>::None,
            )
                .into_val(&env),
        );

        if traded.2.is_some() {
            env.panic_with_error(TakeError::RemainderLeft);
        }
        if traded.1 < min_usdc {
            env.panic_with_error(TakeError::BelowMinimum);
        }
        (traded.0, traded.1)
    }
}

fn reject_duplicates(env: &Env, order_ids: &Vec<u128>) {
    let len = order_ids.len();
    for i in 0..len {
        let id = order_ids.get(i).unwrap();
        for j in (i + 1)..len {
            if order_ids.get(j).unwrap() == id {
                refuse(env, id, TakeError::DuplicateOrder);
            }
        }
    }
}

fn read_order(env: &Env, axis: &Address, id: u128) -> Option<Order> {
    env.invoke_contract(axis, &Symbol::new(env, "order"), (id,).into_val(env))
}

fn limit_price(sell_xlm_amount: i128, min_usdc: i128) -> i128 {
    let scaled = min_usdc.checked_mul(PRECISION).unwrap();
    let price = (scaled + sell_xlm_amount - 1) / sell_xlm_amount;
    if price < 100 {
        100
    } else {
        price
    }
}

fn fill_sell(left: i128, amount: i128, price: i128) -> (i128, i128) {
    let cost = mul_div_ceil(amount, price, PRECISION);
    if left >= cost {
        (cost, amount)
    } else {
        let bought = mul_div_floor(left, PRECISION, price);
        let sold = mul_div_ceil(bought, price, PRECISION);
        (sold, bought)
    }
}

fn is_dust(amount: i128, price: i128) -> bool {
    // Leftover XLM is dust when it cannot buy one USDC base unit at the maker price.
    price > 0 && mul_div_floor(amount, PRECISION, price) == 0
}

fn mul_div_floor(a: i128, b: i128, denom: i128) -> i128 {
    a.checked_mul(b).unwrap() / denom
}

fn mul_div_ceil(a: i128, b: i128, denom: i128) -> i128 {
    let prod = a.checked_mul(b).unwrap();
    (prod + denom - 1) / denom
}

fn refuse(env: &Env, order_id: u128, error: TakeError) -> ! {
    log!(env, "backed refusal", order_id);
    env.panic_with_error(error)
}

mod test;
