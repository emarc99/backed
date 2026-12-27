use soroban_sdk::{token, Address, Env, IntoVal, Symbol, Vec};

use crate::errors::TakeError;
use crate::math;
use crate::types::{OrderKind, TradeDirection, TradeStep};

pub fn settle_trade(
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

pub fn settle_swap(
    env: &Env,
    axis: &Address,
    trader: &Address,
    direction: TradeDirection,
    selling: &Address,
    primary_amount: i128,
    limit_amount: i128,
    path: Vec<TradeStep>,
    live_until: u32,
) -> (i128, i128) {
    let sell_token = token::Client::new(env, selling);
    let prior = sell_token.allowance(trader, axis);
    let spend = if direction == TradeDirection::Sell {
        primary_amount
    } else {
        limit_amount
    };
    let approved = prior.checked_add(spend).unwrap();
    sell_token.approve(trader, axis, &approved, &live_until);

    // AXIS swap always takes selling_amount then buying_amount.
    // Sell: primary is the sell amount, limit is the minimum out.
    // Buy: primary is the exact out, limit is the maximum in.
    let (selling_amount, buying_amount) = if direction == TradeDirection::Sell {
        (primary_amount, limit_amount)
    } else {
        (limit_amount, primary_amount)
    };
    let traded: (i128, i128) = env.invoke_contract(
        axis,
        &Symbol::new(env, "swap"),
        (
            direction,
            trader.clone(),
            selling.clone(),
            selling_amount,
            buying_amount,
            path,
            Option::<()>::None,
        )
            .into_val(env),
    );
    restore_allowance(env, selling, trader, axis, prior, live_until, traded.0, approved);
    traded
}

pub fn restore_allowance(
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
