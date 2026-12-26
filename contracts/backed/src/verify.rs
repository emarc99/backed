use soroban_sdk::{token, Address, Env, IntoVal, Map, Symbol, Vec};

use crate::errors::{refuse, TakeError};
use crate::math::{fill_buy, fill_sell, is_dust, sell_threshold, MAX_ORDERS};
use crate::types::Order;

pub fn read_order(env: &Env, axis: &Address, id: u128) -> Option<Order> {
    env.invoke_contract(axis, &Symbol::new(env, "order"), (id,).into_val(env))
}

pub fn reject_duplicates(env: &Env, hop: u32, order_ids: &Vec<u128>) {
    let len = order_ids.len();
    for i in 0..len {
        let id = order_ids.get(i).unwrap();
        for j in (i + 1)..len {
            if order_ids.get(j).unwrap() == id {
                refuse(env, hop, i, id, TakeError::DuplicateOrder);
            }
        }
    }
}

pub fn require_live_until(env: &Env, live_until: u32) {
    if live_until <= env.ledger().sequence() {
        refuse(env, 0, 0, 0, TakeError::InvalidAmount);
    }
}

pub(crate) fn is_classic_account(address: &Address) -> bool {
    let text = address.to_string();
    if text.len() != 56 {
        return false;
    }
    let mut bytes = [0u8; 56];
    text.copy_into_slice(&mut bytes);
    bytes[0] == b'G'
}

/// Open a missing trustline only for a classic account, and never for native XLM.
pub fn trust_if_classic(env: &Env, token: &Address, native_xlm: &Address, trader: &Address) {
    if token == native_xlm || !is_classic_account(trader) {
        return;
    }
    token::StellarAssetClient::new(env, token).trust(trader);
}

fn claim_key(owner: &Address, selling: &Address) -> (Address, Address) {
    (owner.clone(), selling.clone())
}

fn check_backing(
    env: &Env,
    axis: &Address,
    hop: u32,
    index: u32,
    order: &Order,
    need: i128,
    claimed: &mut Map<(Address, Address), i128>,
) {
    let key = claim_key(&order.owner, &order.selling);
    let already = claimed.get(key.clone()).unwrap_or(0);
    let total = already.checked_add(need).unwrap();
    let token = token::Client::new(env, &order.selling);
    let balance = token.balance(&order.owner);
    let allowance = token.allowance(&order.owner, axis);
    if balance < total || allowance < total {
        refuse(env, hop, index, order.id, TakeError::Unbacked);
    }
    claimed.set(key, total);
}

fn load_checked(
    env: &Env,
    axis: &Address,
    hop: u32,
    index: u32,
    id: u128,
    selling: &Address,
    buying: &Address,
) -> Order {
    let order = read_order(env, axis, id).unwrap_or_else(|| {
        refuse(env, hop, index, id, TakeError::OrderMissing);
    });
    if order.selling != *buying || order.buying != *selling {
        refuse(env, hop, index, id, TakeError::WrongPair);
    }
    if order.expires > 0 && order.expires <= env.ledger().timestamp() {
        refuse(env, hop, index, id, TakeError::OrderExpired);
    }
    order
}

pub struct Walk {
    pub sold: i128,
    pub bought: i128,
    pub highest_price: i128,
}

/// Taker sells `selling` for `buying`. Each maker order sells `buying` and buys `selling`.
pub fn walk_sell(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    sell_amount: i128,
    threshold: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Walk {
    if order_ids.is_empty() {
        refuse(env, hop, 0, 0, TakeError::EmptyOrders);
    }
    if order_ids.len() > MAX_ORDERS {
        refuse(env, hop, 0, 0, TakeError::TooManyOrders);
    }
    reject_duplicates(env, hop, order_ids);

    let mut left = sell_amount;
    let mut bought_total: i128 = 0;
    let mut sold_total: i128 = 0;
    let mut highest_price: i128 = 0;

    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let order = load_checked(env, axis, hop, index, id, selling, buying);
        if order.price > threshold {
            refuse(env, hop, index, id, TakeError::WorsePrice);
        }
        let (sold, bought) = fill_sell(left, order.amount, order.price);
        if bought == 0 || sold == 0 {
            refuse(env, hop, index, id, TakeError::CannotFill);
        }
        check_backing(env, axis, hop, index, &order, bought, claimed);
        left = left.checked_sub(sold).unwrap();
        sold_total = sold_total.checked_add(sold).unwrap();
        bought_total = bought_total.checked_add(bought).unwrap();
        if order.price > highest_price {
            highest_price = order.price;
        }
        if left == 0 {
            break;
        }
    }

    if left > 0 && !is_dust(left, highest_price) {
        let last_index = order_ids.len() - 1;
        let last = order_ids.get(last_index).unwrap();
        refuse(env, hop, last_index, last, TakeError::CannotFill);
    }

    Walk {
        sold: sold_total,
        bought: bought_total,
        highest_price,
    }
}

pub fn walk_buy(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    exact_out: i128,
    max_in: i128,
    price_limit: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Walk {
    if order_ids.is_empty() {
        refuse(env, hop, 0, 0, TakeError::EmptyOrders);
    }
    if order_ids.len() > MAX_ORDERS {
        refuse(env, hop, 0, 0, TakeError::TooManyOrders);
    }
    reject_duplicates(env, hop, order_ids);

    let mut need = exact_out;
    let mut left_in = max_in;
    let mut bought_total: i128 = 0;
    let mut sold_total: i128 = 0;
    let mut highest_price: i128 = 0;

    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let order = load_checked(env, axis, hop, index, id, selling, buying);
        if order.price > price_limit {
            refuse(env, hop, index, id, TakeError::WorsePrice);
        }
        let (sold, bought) = fill_buy(need, order.amount, order.price, left_in);
        if bought == 0 || sold == 0 {
            refuse(env, hop, index, id, TakeError::CannotFill);
        }
        check_backing(env, axis, hop, index, &order, bought, claimed);
        need = need.checked_sub(bought).unwrap();
        left_in = left_in.checked_sub(sold).unwrap();
        sold_total = sold_total.checked_add(sold).unwrap();
        bought_total = bought_total.checked_add(bought).unwrap();
        if order.price > highest_price {
            highest_price = order.price;
        }
        if need == 0 {
            break;
        }
    }

    if need > 0 {
        let last_index = order_ids.len() - 1;
        let last = order_ids.get(last_index).unwrap();
        refuse(env, hop, last_index, last, TakeError::CannotFill);
    }

    Walk {
        sold: sold_total,
        bought: bought_total,
        highest_price,
    }
}

pub fn sell_limit_threshold(sell_amount: i128, min_out: i128) -> i128 {
    sell_threshold(crate::math::limit_price_sell(sell_amount, min_out))
}
