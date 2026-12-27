use soroban_sdk::{token, Address, Env, IntoVal, Map, Symbol, Vec};

use crate::errors::{refuse, TakeError};
use crate::math::{fill_buy, fill_sell, is_dust, sell_threshold, MAX_HOPS, MAX_ORDERS};
use crate::types::{InspectionResult, Order, TradeDirection, TradeStep};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refusal {
    pub hop: u32,
    pub index: u32,
    pub order_id: u128,
    pub error: TakeError,
}

impl Refusal {
    pub fn new(hop: u32, index: u32, order_id: u128, error: TakeError) -> Self {
        Self {
            hop,
            index,
            order_id,
            error,
        }
    }

    pub fn raise(self, env: &Env) -> ! {
        refuse(env, self.hop, self.index, self.order_id, self.error)
    }

    pub fn inspection(self) -> InspectionResult {
        InspectionResult::Refused(self.hop, self.index, self.order_id, self.error as u32)
    }
}

pub struct Walk {
    pub sold: i128,
    pub bought: i128,
}

pub fn read_order(env: &Env, axis: &Address, id: u128) -> Option<Order> {
    env.invoke_contract(axis, &Symbol::new(env, "order"), (id,).into_val(env))
}

pub fn reject_duplicates(hop: u32, order_ids: &Vec<u128>) -> Result<(), Refusal> {
    let len = order_ids.len();
    for i in 0..len {
        let id = order_ids.get(i).unwrap();
        for j in (i + 1)..len {
            if order_ids.get(j).unwrap() == id {
                return Err(Refusal::new(hop, i, id, TakeError::DuplicateOrder));
            }
        }
    }
    Ok(())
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

fn check_backing(
    env: &Env,
    axis: &Address,
    hop: u32,
    index: u32,
    order: &Order,
    need: i128,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<(), Refusal> {
    let key = (order.owner.clone(), order.selling.clone());
    let already = claimed.get(key.clone()).unwrap_or(0);
    let total = already.checked_add(need).unwrap();
    let token = token::Client::new(env, &order.selling);
    if token.balance(&order.owner) < total || token.allowance(&order.owner, axis) < total {
        return Err(Refusal::new(hop, index, order.id, TakeError::Unbacked));
    }
    claimed.set(key, total);
    Ok(())
}

fn load_checked(
    env: &Env,
    axis: &Address,
    hop: u32,
    index: u32,
    id: u128,
    selling: &Address,
    buying: &Address,
) -> Result<Order, Refusal> {
    let order = read_order(env, axis, id)
        .ok_or_else(|| Refusal::new(hop, index, id, TakeError::OrderMissing))?;
    if order.selling != *buying || order.buying != *selling {
        return Err(Refusal::new(hop, index, id, TakeError::WrongPair));
    }
    if order.expires > 0 && order.expires <= env.ledger().timestamp() {
        return Err(Refusal::new(hop, index, id, TakeError::OrderExpired));
    }
    Ok(order)
}

fn guard_orders(hop: u32, order_ids: &Vec<u128>) -> Result<(), Refusal> {
    if order_ids.is_empty() {
        return Err(Refusal::new(hop, 0, 0, TakeError::EmptyOrders));
    }
    if order_ids.len() > MAX_ORDERS {
        return Err(Refusal::new(hop, 0, 0, TakeError::TooManyOrders));
    }
    reject_duplicates(hop, order_ids)
}

/// Taker sells `selling` for `buying`. Each maker order sells `buying` and buys `selling`.
/// `threshold` of `None` skips the per-order price floor. Multi-hop paths bound the route at the end.
pub fn try_walk_sell(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    sell_amount: i128,
    threshold: Option<i128>,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<Walk, Refusal> {
    guard_orders(hop, order_ids)?;

    let mut left = sell_amount;
    let mut bought_total: i128 = 0;
    let mut sold_total: i128 = 0;
    let mut highest_price: i128 = 0;

    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let order = load_checked(env, axis, hop, index, id, selling, buying)?;
        if let Some(limit) = threshold {
            if order.price > limit {
                return Err(Refusal::new(hop, index, id, TakeError::WorsePrice));
            }
        }
        let (sold, bought) = fill_sell(left, order.amount, order.price);
        if bought == 0 || sold == 0 {
            return Err(Refusal::new(hop, index, id, TakeError::CannotFill));
        }
        check_backing(env, axis, hop, index, &order, bought, claimed)?;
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
        return Err(Refusal::new(hop, last_index, last, TakeError::CannotFill));
    }

    Ok(Walk {
        sold: sold_total,
        bought: bought_total,
    })
}

pub fn try_walk_buy(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    exact_out: i128,
    max_in: i128,
    price_limit: Option<i128>,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<Walk, Refusal> {
    guard_orders(hop, order_ids)?;

    let mut need = exact_out;
    let mut left_in = max_in;
    let mut bought_total: i128 = 0;
    let mut sold_total: i128 = 0;

    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let order = load_checked(env, axis, hop, index, id, selling, buying)?;
        if let Some(limit) = price_limit {
            if order.price > limit {
                return Err(Refusal::new(hop, index, id, TakeError::WorsePrice));
            }
        }
        let (sold, bought) = fill_buy(need, order.amount, order.price, left_in);
        if bought == 0 || sold == 0 {
            return Err(Refusal::new(hop, index, id, TakeError::CannotFill));
        }
        check_backing(env, axis, hop, index, &order, bought, claimed)?;
        need = need.checked_sub(bought).unwrap();
        left_in = left_in.checked_sub(sold).unwrap();
        sold_total = sold_total.checked_add(sold).unwrap();
        bought_total = bought_total.checked_add(bought).unwrap();
        if need == 0 {
            break;
        }
    }

    if need > 0 {
        let last_index = order_ids.len() - 1;
        let last = order_ids.get(last_index).unwrap();
        return Err(Refusal::new(hop, last_index, last, TakeError::CannotFill));
    }

    Ok(Walk {
        sold: sold_total,
        bought: bought_total,
    })
}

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
    try_walk_sell(
        env,
        axis,
        hop,
        selling,
        buying,
        sell_amount,
        Some(threshold),
        order_ids,
        claimed,
    )
    .unwrap_or_else(|refusal| refusal.raise(env))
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
    try_walk_buy(
        env,
        axis,
        hop,
        selling,
        buying,
        exact_out,
        max_in,
        Some(price_limit),
        order_ids,
        claimed,
    )
    .unwrap_or_else(|refusal| refusal.raise(env))
}

pub fn sell_limit_threshold(sell_amount: i128, min_out: i128) -> i128 {
    sell_threshold(crate::math::limit_price_sell(sell_amount, min_out))
}

pub fn inspect_path(
    env: &Env,
    axis: &Address,
    direction: TradeDirection,
    selling: &Address,
    primary_amount: i128,
    limit_amount: i128,
    path: &Vec<TradeStep>,
) -> InspectionResult {
    match try_inspect_path(
        env,
        axis,
        direction,
        selling,
        primary_amount,
        limit_amount,
        path,
    ) {
        Ok(walk) => InspectionResult::Ok(walk.sold, walk.bought),
        Err(refusal) => refusal.inspection(),
    }
}

fn try_inspect_path(
    env: &Env,
    axis: &Address,
    direction: TradeDirection,
    selling: &Address,
    primary_amount: i128,
    limit_amount: i128,
    path: &Vec<TradeStep>,
) -> Result<Walk, Refusal> {
    if path.is_empty() || path.len() > MAX_HOPS {
        return Err(Refusal::new(0, 0, 0, TakeError::TooManyHops));
    }
    let mut total_orders = 0u32;
    for hop in 0..path.len() {
        total_orders = total_orders.saturating_add(path.get(hop).unwrap().orders.len());
    }
    if total_orders > MAX_ORDERS {
        return Err(Refusal::new(0, 0, 0, TakeError::TooManyOrders));
    }

    let mut claimed: Map<(Address, Address), i128> = Map::new(env);
    if direction == TradeDirection::Sell {
        let mut hop_selling = selling.clone();
        let mut amount_in = primary_amount;
        let mut bought = 0i128;
        for hop in 0..path.len() {
            let step = path.get(hop).unwrap();
            let walked = try_walk_sell(
                env,
                axis,
                hop,
                &hop_selling,
                &step.asset,
                amount_in,
                None,
                &step.orders,
                &mut claimed,
            )?;
            bought = walked.bought;
            amount_in = walked.bought;
            hop_selling = step.asset;
        }
        if bought < limit_amount {
            return Err(Refusal::new(path.len() - 1, 0, 0, TakeError::BelowMinimum));
        }
        Ok(Walk {
            sold: primary_amount,
            bought,
        })
    } else {
        // Buy walks backward. The last hop's exact out is the trader's target.
        // Each earlier hop must buy exactly what the next hop spends.
        let mut need_out = primary_amount;
        let mut first_sold = 0i128;
        let mut hop = path.len();
        while hop > 0 {
            hop -= 1;
            let step = path.get(hop).unwrap();
            let hop_selling = if hop == 0 {
                selling.clone()
            } else {
                path.get(hop - 1).unwrap().asset
            };
            let max_in = if hop == 0 { limit_amount } else { i128::MAX };
            let walked = try_walk_buy(
                env,
                axis,
                hop,
                &hop_selling,
                &step.asset,
                need_out,
                max_in,
                None,
                &step.orders,
                &mut claimed,
            )?;
            if hop == 0 {
                first_sold = walked.sold;
            }
            need_out = walked.sold;
        }
        if first_sold > limit_amount {
            return Err(Refusal::new(0, 0, 0, TakeError::BelowMinimum));
        }
        Ok(Walk {
            sold: first_sold,
            bought: primary_amount,
        })
    }
}
