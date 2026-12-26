#![no_std]

mod errors;
mod math;
mod types;
pub(crate) mod verify;

use soroban_sdk::{contract, contractimpl, token, Address, Env, IntoVal, Map, Symbol, Vec};

pub use errors::TakeError;
pub use types::{InspectionResult, Order, OrderKind, TradeDirection, TradeStep};

use math::{limit_price_buy, limit_price_sell, MAX_HOPS, MAX_ORDERS};
use types::DataKey;
use verify::{
    require_live_until, sell_limit_threshold, trust_if_classic, walk_buy, walk_sell,
};

#[contract]
pub struct Backed;

#[contractimpl]
impl Backed {
    pub fn __constructor(env: Env, axis: Address, native_xlm: Address) {
        env.storage().instance().set(&DataKey::Axis, &axis);
        env.storage().instance().set(&DataKey::NativeXlm, &native_xlm);
    }

    pub fn axis(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Axis).unwrap()
    }

    pub fn native_xlm(env: Env) -> Address {
        env.storage().instance().get(&DataKey::NativeXlm).unwrap()
    }

    /// Sell a fixed XLM amount for at least `min_usdc` of the pair named by the listed orders.
    pub fn take(
        env: Env,
        trader: Address,
        sell_xlm_amount: i128,
        min_usdc: i128,
        order_ids: Vec<u128>,
        live_until: u32,
    ) -> (i128, i128) {
        if order_ids.len() > MAX_ORDERS {
            errors::refuse(&env, 0, 0, 0, TakeError::TooManyOrders);
        }
        let first = order_ids
            .get(0)
            .unwrap_or_else(|| errors::refuse(&env, 0, 0, 0, TakeError::EmptyOrders));
        let axis = Self::axis(env.clone());
        let order = verify::read_order(&env, &axis, first).unwrap_or_else(|| {
            errors::refuse(&env, 0, 0, first, TakeError::OrderMissing);
        });
        Self::take_exact_in(
            env,
            trader,
            order.buying,
            order.selling,
            sell_xlm_amount,
            min_usdc,
            order_ids,
            live_until,
        )
    }

    pub fn take_exact_in(
        env: Env,
        trader: Address,
        selling: Address,
        buying: Address,
        sell_amount: i128,
        min_out: i128,
        order_ids: Vec<u128>,
        live_until: u32,
    ) -> (i128, i128) {
        trader.require_auth();
        if sell_amount <= 0 || min_out <= 0 {
            errors::refuse(&env, 0, 0, 0, TakeError::InvalidAmount);
        }
        require_live_until(&env, live_until);

        let axis = Self::axis(env.clone());
        let native = Self::native_xlm(env.clone());
        trust_if_classic(&env, &buying, &native, &trader);

        let mut claimed: Map<(Address, Address), i128> = Map::new(&env);
        let walked = walk_sell(
            &env,
            &axis,
            0,
            &selling,
            &buying,
            sell_amount,
            sell_limit_threshold(sell_amount, min_out),
            &order_ids,
            &mut claimed,
        );
        if walked.bought < min_out {
            errors::refuse(&env, 0, 0, 0, TakeError::BelowMinimum);
        }

        let sold_bought = settle_trade(
            &env,
            &axis,
            &trader,
            TradeDirection::Sell,
            sell_amount,
            &selling,
            &buying,
            limit_price_sell(sell_amount, min_out),
            &order_ids,
            live_until,
        );
        if sold_bought.1 < min_out {
            env.panic_with_error(TakeError::BelowMinimum);
        }
        sold_bought
    }

    pub fn pay_exact_out(
        env: Env,
        trader: Address,
        selling: Address,
        buying: Address,
        exact_out: i128,
        max_in: i128,
        order_ids: Vec<u128>,
        live_until: u32,
    ) -> (i128, i128) {
        trader.require_auth();
        if exact_out <= 0 || max_in <= 0 {
            errors::refuse(&env, 0, 0, 0, TakeError::InvalidAmount);
        }
        require_live_until(&env, live_until);

        let axis = Self::axis(env.clone());
        let native = Self::native_xlm(env.clone());
        trust_if_classic(&env, &buying, &native, &trader);

        let price = limit_price_buy(max_in, exact_out);
        let mut claimed: Map<(Address, Address), i128> = Map::new(&env);
        let walked = walk_buy(
            &env,
            &axis,
            0,
            &selling,
            &buying,
            exact_out,
            max_in,
            price,
            &order_ids,
            &mut claimed,
        );
        if walked.sold > max_in || walked.bought != exact_out {
            errors::refuse(&env, 0, 0, 0, TakeError::BelowMinimum);
        }

        let sold_bought = settle_trade(
            &env,
            &axis,
            &trader,
            TradeDirection::Buy,
            exact_out,
            &selling,
            &buying,
            price,
            &order_ids,
            live_until,
        );
        if sold_bought.0 > max_in || sold_bought.1 != exact_out {
            env.panic_with_error(TakeError::BelowMinimum);
        }
        sold_bought
    }

    pub fn swap_path(
        env: Env,
        direction: TradeDirection,
        trader: Address,
        selling: Address,
        primary_amount: i128,
        limit_amount: i128,
        path: Vec<TradeStep>,
        live_until: u32,
    ) -> (i128, i128) {
        trader.require_auth();
        if primary_amount <= 0 || limit_amount <= 0 {
            errors::refuse(&env, 0, 0, 0, TakeError::InvalidAmount);
        }
        require_live_until(&env, live_until);
        let walked = inspect_steps(
            &env,
            direction,
            &selling,
            primary_amount,
            limit_amount,
            &path,
        );
        if let InspectionResult::Refused(hop, index, order_id, code) = walked {
            let error = code_to_error(code);
            errors::refuse(&env, hop, index, order_id, error);
        }

        let axis = Self::axis(env.clone());
        let native = Self::native_xlm(env.clone());
        let last = path.get(path.len() - 1).unwrap();
        trust_if_classic(&env, &last.asset, &native, &trader);

        let sell_token = token::Client::new(&env, &selling);
        let prior = sell_token.allowance(&trader, &axis);
        let spend = if direction == TradeDirection::Sell {
            primary_amount
        } else {
            limit_amount
        };
        let approved = prior.checked_add(spend).unwrap();
        sell_token.approve(&trader, &axis, &approved, &live_until);

        let traded: (i128, i128) = env.invoke_contract(
            &axis,
            &Symbol::new(&env, "swap"),
            (
                direction,
                trader.clone(),
                selling.clone(),
                primary_amount,
                limit_amount,
                path,
                Option::<()>::None,
            )
                .into_val(&env),
        );

        restore_allowance(&env, &selling, &trader, &axis, prior, live_until, traded.0, approved);
        traded
    }

    pub fn inspect_path(
        env: Env,
        direction: TradeDirection,
        selling: Address,
        primary_amount: i128,
        limit_amount: i128,
        path: Vec<TradeStep>,
    ) -> InspectionResult {
        inspect_steps(
            &env,
            direction,
            &selling,
            primary_amount,
            limit_amount,
            &path,
        )
    }
}

fn code_to_error(code: u32) -> TakeError {
    match code {
        1 => TakeError::InvalidAmount,
        2 => TakeError::EmptyOrders,
        3 => TakeError::DuplicateOrder,
        4 => TakeError::TooManyOrders,
        5 => TakeError::OrderMissing,
        6 => TakeError::WrongPair,
        7 => TakeError::WorsePrice,
        8 => TakeError::Unbacked,
        9 => TakeError::CannotFill,
        10 => TakeError::BelowMinimum,
        11 => TakeError::RemainderLeft,
        12 => TakeError::OrderExpired,
        13 => TakeError::TooManyHops,
        _ => TakeError::CannotFill,
    }
}

fn inspect_steps(
    env: &Env,
    direction: TradeDirection,
    selling: &Address,
    primary_amount: i128,
    limit_amount: i128,
    path: &Vec<TradeStep>,
) -> InspectionResult {
    if path.is_empty() || path.len() > MAX_HOPS {
        return InspectionResult::Refused(0, 0, 0, TakeError::TooManyHops as u32);
    }
    let axis = Backed::axis(env.clone());
    let mut claimed: Map<(Address, Address), i128> = Map::new(env);
    let mut total_orders = 0u32;
    let mut hop_selling = selling.clone();
    let mut amount_in = if direction == TradeDirection::Sell {
        primary_amount
    } else {
        limit_amount
    };
    let mut bought = 0i128;
    let mut first_sold = 0i128;

    for hop in 0..path.len() {
        let step = path.get(hop).unwrap();
        total_orders = total_orders.saturating_add(step.orders.len());
        if total_orders > MAX_ORDERS {
            return InspectionResult::Refused(hop, 0, 0, TakeError::TooManyOrders as u32);
        }
        let walked = if direction == TradeDirection::Sell {
            match try_walk_sell(env, &axis, hop, &hop_selling, &step.asset, amount_in, &step.orders, &mut claimed) {
                Ok(walk) => walk,
                Err(refusal) => return refusal,
            }
        } else {
            let exact_out = if hop + 1 == path.len() {
                primary_amount
            } else {
                amount_in
            };
            match try_walk_buy(
                env,
                &axis,
                hop,
                &hop_selling,
                &step.asset,
                exact_out,
                amount_in,
                &step.orders,
                &mut claimed,
            ) {
                Ok(walk) => walk,
                Err(refusal) => return refusal,
            }
        };
        if hop == 0 {
            first_sold = walked.sold;
        }
        bought = walked.bought;
        amount_in = walked.bought;
        hop_selling = step.asset;
    }

    if direction == TradeDirection::Sell && bought < limit_amount {
        return InspectionResult::Refused(path.len() - 1, 0, 0, TakeError::BelowMinimum as u32);
    }
    InspectionResult::Ok(
        if direction == TradeDirection::Sell {
            primary_amount
        } else {
            first_sold
        },
        bought,
    )
}

fn try_walk_sell(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    sell_amount: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<verify::Walk, InspectionResult> {
    // inspect_path must not trap. Re-run the checks and convert the first failure.
    if order_ids.is_empty() {
        return Err(InspectionResult::Refused(hop, 0, 0, TakeError::EmptyOrders as u32));
    }
    // Use a dry walk by calling the same reader. walk_sell panics, so inspect uses a local copy.
    inspect_sell(env, axis, hop, selling, buying, sell_amount, order_ids, claimed)
}

fn try_walk_buy(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    exact_out: i128,
    max_in: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<verify::Walk, InspectionResult> {
    inspect_buy(env, axis, hop, selling, buying, exact_out, max_in, order_ids, claimed)
}

fn inspect_sell(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    sell_amount: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<verify::Walk, InspectionResult> {
    let mut left = sell_amount;
    let mut bought_total = 0i128;
    let mut sold_total = 0i128;
    let mut highest = 0i128;
    // No price floor on a hop: AXIS applies the path bound at the end. Still reject missing, wrong pair, expiry, unbacked.
    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let Some(order) = verify::read_order(env, axis, id) else {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::OrderMissing as u32));
        };
        if order.selling != *buying || order.buying != *selling {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::WrongPair as u32));
        }
        if order.expires > 0 && order.expires <= env.ledger().timestamp() {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::OrderExpired as u32));
        }
        let (sold, bought) = math::fill_sell(left, order.amount, order.price);
        if bought == 0 || sold == 0 {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::CannotFill as u32));
        }
        let key = (order.owner.clone(), order.selling.clone());
        let already = claimed.get(key.clone()).unwrap_or(0);
        let need = already.checked_add(bought).unwrap();
        let token = token::Client::new(env, &order.selling);
        if token.balance(&order.owner) < need || token.allowance(&order.owner, axis) < need {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::Unbacked as u32));
        }
        claimed.set(key, need);
        left -= sold;
        sold_total += sold;
        bought_total += bought;
        if order.price > highest {
            highest = order.price;
        }
        if left == 0 {
            break;
        }
    }
    if left > 0 && !math::is_dust(left, highest) {
        let last = order_ids.len() - 1;
        let id = order_ids.get(last).unwrap();
        return Err(InspectionResult::Refused(hop, last, id, TakeError::CannotFill as u32));
    }
    Ok(verify::Walk {
        sold: sold_total,
        bought: bought_total,
        highest_price: highest,
    })
}

fn inspect_buy(
    env: &Env,
    axis: &Address,
    hop: u32,
    selling: &Address,
    buying: &Address,
    exact_out: i128,
    max_in: i128,
    order_ids: &Vec<u128>,
    claimed: &mut Map<(Address, Address), i128>,
) -> Result<verify::Walk, InspectionResult> {
    let mut need = exact_out;
    let mut left_in = max_in;
    let mut bought_total = 0i128;
    let mut sold_total = 0i128;
    for (index, id) in order_ids.iter().enumerate() {
        let index = index as u32;
        let Some(order) = verify::read_order(env, axis, id) else {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::OrderMissing as u32));
        };
        if order.selling != *buying || order.buying != *selling {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::WrongPair as u32));
        }
        if order.expires > 0 && order.expires <= env.ledger().timestamp() {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::OrderExpired as u32));
        }
        let (sold, bought) = math::fill_buy(need, order.amount, order.price, left_in);
        if bought == 0 || sold == 0 {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::CannotFill as u32));
        }
        let key = (order.owner.clone(), order.selling.clone());
        let already = claimed.get(key.clone()).unwrap_or(0);
        let total = already.checked_add(bought).unwrap();
        let token = token::Client::new(env, &order.selling);
        if token.balance(&order.owner) < total || token.allowance(&order.owner, axis) < total {
            return Err(InspectionResult::Refused(hop, index, id, TakeError::Unbacked as u32));
        }
        claimed.set(key, total);
        need -= bought;
        left_in -= sold;
        sold_total += sold;
        bought_total += bought;
        if need == 0 {
            break;
        }
    }
    if need > 0 {
        let last = order_ids.len().saturating_sub(1);
        let id = order_ids.get(last).unwrap_or(0);
        return Err(InspectionResult::Refused(hop, last, id, TakeError::CannotFill as u32));
    }
    Ok(verify::Walk {
        sold: sold_total,
        bought: bought_total,
        highest_price: 0,
    })
}

fn settle_trade(
    env: &Env,
    axis: &Address,
    trader: &Address,
    direction: TradeDirection,
    amount: i128,
    selling: &Address,
    buying: &Address,
    price: i128,
    order_ids: &Vec<u128>,
    live_until: u32,
) -> (i128, i128) {
    let sell_token = token::Client::new(env, selling);
    let prior = sell_token.allowance(trader, axis);
    let spend = if direction == TradeDirection::Sell {
        amount
    } else {
        // Buy approves the price cap implied by the walk: amount is exact out, price is max in per out.
        math::mul_div_ceil(amount, price, math::PRECISION)
    };
    let approved = prior.checked_add(spend).unwrap();
    sell_token.approve(trader, axis, &approved, &live_until);

    let traded: (i128, i128, Option<u128>) = env.invoke_contract(
        axis,
        &Symbol::new(env, "trade"),
        (
            direction,
            OrderKind::FillOrKill,
            trader.clone(),
            amount,
            selling.clone(),
            buying.clone(),
            price,
            order_ids.clone(),
            0_u64,
            0_u64,
            Option::<()>::None,
        )
            .into_val(env),
    );
    if traded.2.is_some() {
        env.panic_with_error(TakeError::RemainderLeft);
    }
    restore_allowance(env, selling, trader, axis, prior, live_until, traded.0, approved);
    (traded.0, traded.1)
}

fn restore_allowance(
    env: &Env,
    selling: &Address,
    trader: &Address,
    axis: &Address,
    prior: i128,
    live_until: u32,
    sold: i128,
    approved: i128,
) {
    let left = approved.checked_sub(sold).unwrap_or(prior);
    if left != prior {
        token::Client::new(env, selling).approve(trader, axis, &prior, &live_until);
    }
}

#[cfg(test)]
mod tests;
