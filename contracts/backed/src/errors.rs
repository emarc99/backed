use soroban_sdk::{contracterror, symbol_short, Env};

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

/// Publish the refused hop, order index, order id, and error before the trap.
/// `log!` is compiled out of a release WASM (`debug-assertions = false`).
/// A contract event stays in the failed transaction's diagnostic events.
pub fn refuse(env: &Env, hop_index: u32, order_index: u32, order_id: u128, error: TakeError) -> ! {
    env.events().publish(
        (symbol_short!("refuse"), hop_index, order_index),
        (order_id, error as u32),
    );
    env.panic_with_error(error)
}
