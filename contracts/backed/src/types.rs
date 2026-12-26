use soroban_sdk::{contracttype, Address, Vec};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Axis,
    NativeXlm,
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
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TradeStep {
    pub asset: Address,
    pub orders: Vec<u128>,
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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InspectionResult {
    Ok(i128, i128),
    Refused(u32, u32, u128, u32),
}
