use soroban_sdk::contracterror;

/// Codes start at 101 so they never collide with AXIS (7xx) or token (1 to 13) errors, which can
/// surface through a payment.
#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PayError {
    InvalidAmount = 101,
    InvalidInvoiceId = 102,
    InvalidMerchant = 103,
    InvoiceAlreadyPaid = 104,
    MerchantCannotReceive = 105,
    Underfilled = 106,
    InvoiceNotIssued = 107,
    InvoiceAmountMismatch = 108,
    InvoiceAlreadyIssued = 109,
}
