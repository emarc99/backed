#![no_std]

mod errors;
mod math;
mod settle;
mod types;
pub(crate) mod verify;

use soroban_sdk::{contract, contractimpl, Address, Env, Map, Vec};

pub use errors::TakeError;
pub use types::{InspectionResult, Order, OrderKind, TradeDirection, TradeStep};

use math::{limit_price_buy, limit_price_sell, MAX_ORDERS};
use types::DataKey;
use verify::{require_live_until, sell_limit_threshold, trust_if_classic, walk_buy, walk_sell};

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

    /// Sell a fixed XLM amount for at least `min_usdc`.
    /// The first listed order must buy native XLM. The pair is not taken from that order blindly.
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
        let native = Self::native_xlm(env.clone());
        let order = verify::read_order(&env, &axis, first).unwrap_or_else(|| {
            errors::refuse(&env, 0, 0, first, TakeError::OrderMissing);
        });
        if order.buying != native {
            errors::refuse(&env, 0, 0, first, TakeError::WrongPair);
        }
        Self::take_exact_in(
            env,
            trader,
            native,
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

        let sold_bought = settle::settle_trade(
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

        let sold_bought = settle::settle_trade(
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
        let axis = Self::axis(env.clone());
        let walked = verify::inspect_path(
            &env,
            &axis,
            direction,
            &selling,
            primary_amount,
            limit_amount,
            &path,
        );
        if let InspectionResult::Refused(hop, index, order_id, code) = walked {
            errors::refuse(&env, hop, index, order_id, errors::code_to_error(code));
        }

        let native = Self::native_xlm(env.clone());
        let last = path.get(path.len() - 1).unwrap();
        trust_if_classic(&env, &last.asset, &native, &trader);

        let traded = settle::settle_swap(
            &env,
            &axis,
            &trader,
            direction,
            &selling,
            primary_amount,
            limit_amount,
            path,
            live_until,
        );
        if direction == TradeDirection::Sell && traded.1 < limit_amount {
            env.panic_with_error(TakeError::BelowMinimum);
        }
        if direction == TradeDirection::Buy && (traded.0 > limit_amount || traded.1 != primary_amount) {
            env.panic_with_error(TakeError::BelowMinimum);
        }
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
        let axis = Self::axis(env.clone());
        verify::inspect_path(
            &env,
            &axis,
            direction,
            &selling,
            primary_amount,
            limit_amount,
            &path,
        )
    }
}

#[cfg(test)]
mod tests;
