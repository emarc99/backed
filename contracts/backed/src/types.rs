use soroban_sdk::{contractevent, contracttype, Address, String};

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Axis,
    Xlm,
    Usdc,
    /// Persistent receipt for one merchant's invoice id. Its presence blocks a second payment.
    Paid(Address, String),
    /// The merchant's immutable USDC amount, retained after settlement.
    Issued(Address, String),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub payer: Address,
    pub usdc_amount: i128,
    /// The payer's authorized limit. The refund is `max_xlm - xlm_spent`.
    pub max_xlm: i128,
    pub xlm_spent: i128,
    pub ledger: u32,
    /// Ledger close time, in seconds since the Unix epoch.
    pub paid_at: u64,
}

#[contractevent(topics = ["invoice_paid"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoicePaid {
    #[topic]
    pub merchant: Address,
    pub invoice_id: String,
    pub payer: Address,
    pub usdc_amount: i128,
    pub xlm_spent: i128,
}
