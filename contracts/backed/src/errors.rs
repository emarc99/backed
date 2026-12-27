use soroban_sdk::{contracterror, contractevent, Env};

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
    OrderExpired = 12,
    TooManyHops = 13,
}

/// Survives in a failed transaction's diagnostic events.
/// `log!` is compiled out of a release WASM (`debug-assertions = false`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refuse {
    #[topic]
    pub hop_index: u32,
    #[topic]
    pub order_index: u32,
    pub order_id: u128,
    pub code: u32,
}

pub fn refuse(env: &Env, hop_index: u32, order_index: u32, order_id: u128, error: TakeError) -> ! {
    Refuse {
        hop_index,
        order_index,
        order_id,
        code: error as u32,
    }
    .publish(env);
    env.panic_with_error(error)
}

pub fn code_to_error(code: u32) -> TakeError {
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
